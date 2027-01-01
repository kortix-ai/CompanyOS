import { emptyOnEnd } from '../prompts.ts';
import { probeEffectivePermission } from '@kortix/sdk';

import type { Auth } from '../api/auth.ts';
import { ApiError, withCliErrors } from '../api/client.ts';
import type { OauthFlowStartResponse, OauthPollResponse } from '../api/types.ts';
import { openInBrowser } from '../browser.ts';

import { fail, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';

import { EndOfInputError, readVisible } from '../prompts.ts';
import { C, status } from '../style.ts';
import { sleep } from '@kortix/shared/guards';

import { type CtxOpts, type ProjectCtx, warnDataBoundary } from '../command-helpers.ts';
import { PROVIDER_ENV_VARS } from './provider-catalog.ts';
import { formatDuration } from '../command-helpers.ts';

// Providers that support the OAuth device-code flow: the ones the API's
// `oauthProvider()` serves (apps/api/src/projects/routes/provider-oauth.ts).
export const OAUTH_PROVIDERS = new Set(['openai', 'opencode', 'opencode-go']);

/** `kortix providers login claude`: the caller's own Claude subscription, for Claude models. */
export const CLAUDE_CLI_PROVIDER = 'claude';

interface ClaudeLoginStartResponse { flow_id: string; authorize_url: string; expires_at: string }
interface ClaudeConnectedResponse { connected: boolean; secret_id?: string }

type ClaudeSharing = { mode: 'project' } | { mode: 'private' };

/**
 * Who a new Claude account is for. The web's default, "Everyone in this
 * workspace", needs `project.secret.write` (the API refuses wider sharing
 * without it), so the caller's own verdict decides: everyone when allowed,
 * only the caller otherwise. A probe that fails counts as not allowed.
 */
async function claudeSharing(ctx: ProjectCtx & { auth: Auth }): Promise<ClaudeSharing> {
  try {
    const me = await ctx.client.get<{ user_id: string }>('/me');
    const verdict = await withCliErrors(ctx.auth, () =>
      probeEffectivePermission(ctx.projectId, me.user_id, {
        action: 'project.secret.write',
        resourceType: 'project',
        resourceId: ctx.projectId,
      }),
    );
    return verdict.allowed ? { mode: 'project' } : { mode: 'private' };
  } catch {
    return { mode: 'private' };
  }
}

const claudeSharingText = (sharing: ClaudeSharing) =>
  sharing.mode === 'project' ? 'shared with everyone in this workspace' : 'only you can use it';

/**
 * Agent-friendly steps for a shell with no terminal: `--start` prints the
 * sign-in link and exits, `--flow <id> --code <code>` finishes. `--share
 * workspace` lets every session of the workspace use the plan, triggered
 * ones included; the default stays private to you.
 */
export interface ClaudeFlags { start: boolean; flow?: string; code?: string; share?: string; private: boolean }

export async function claudeLogin(opts: CtxOpts, tokenStdin: boolean, flags: ClaudeFlags, json: boolean): Promise<number> {
  if (flags.share !== undefined && flags.share !== 'private' && flags.share !== 'workspace') {
    return fail('--share is private or workspace');
  }
  if (Boolean(flags.flow) !== Boolean(flags.code)) return fail('--flow and --code go together');
  if (flags.start && (flags.flow || tokenStdin)) return fail('--start begins a sign-in: run --flow <id> --code <code> after it');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  await warnDataBoundary(ctx);
  // --private or --share private keeps it to the caller; --share workspace asks for everyone; else the caller's permission decides.
  const sharing: ClaudeSharing =
    flags.private || flags.share === 'private' ? { mode: 'private' } : flags.share === 'workspace' ? { mode: 'project' } : await claudeSharing(ctx);
  const done = (result: ClaudeConnectedResponse) => {
    if (!result.connected || !result.secret_id) {
      process.stderr.write(`${status.err('Kortix did not store the Claude login. Run the command again.')}\n`);
      return 1;
    }
    if (json) {
      process.stdout.write(`${JSON.stringify({ connected: true, sharing: sharing.mode === 'project' ? 'workspace' : 'private' })}\n`);
      return 0;
    }
    process.stdout.write(
      `\n${status.ok('Connected your Claude subscription')}\n` +
        `  ${C.dim}Added a Claude account: ${claudeSharingText(sharing)}. Claude models (claude-agent/opus, fable, sonnet, haiku) now run on your plan` +
        `${sharing.mode === 'project' ? ' in this workspace\'s sessions' : ' in your sessions'}.${C.reset}\n` +
        `  ${C.dim}Change who can use it in the web under Models → Providers → Anthropic.${C.reset}\n\n`,
    );
    return 0;
  };
  if (tokenStdin) {
    const token = (await Bun.stdin.text()).trim();
    if (!token) return fail('stdin is empty: pipe the token `claude setup-token` printed');
    try {
      return done(await ctx.client.put<ClaudeConnectedResponse>(`/workspaces/${ctx.projectId}/claude-subscription/token`, { token, sharing }));
    } catch (err) {
      return surfaceApiError(err);
    }
  }
  if (flags.flow && flags.code) {
    try {
      return done(await ctx.client.post<ClaudeConnectedResponse>(`/workspaces/${ctx.projectId}/claude-subscription/login/complete`, { flow_id: flags.flow, code: flags.code.trim() }));
    } catch (err) {
      return surfaceApiError(err);
    }
  }
  let flow: ClaudeLoginStartResponse;
  try {
    flow = await ctx.client.post<ClaudeLoginStartResponse>(`/workspaces/${ctx.projectId}/claude-subscription/login/start`, { sharing });
  } catch (err) {
    return surfaceApiError(err);
  }
  if (flags.start) {
    if (json) process.stdout.write(`${JSON.stringify(flow)}\n`);
    else process.stdout.write(`${flow.authorize_url}\n\nThen: kortix providers login claude --flow ${flow.flow_id} --code <code from claude.com>\n`);
    return 0;
  }
  process.stdout.write(
    `\n  ${C.bold}Connect your Claude subscription${C.reset}\n` +
      `  ${C.dim}The new Claude account: ${claudeSharingText(sharing)}${sharing.mode === 'project' ? ' (pass --private to keep it to you)' : ''}.${C.reset}\n` +
      `  ${C.dim}Open this URL, sign in with the Claude account that has your plan, and approve:${C.reset}\n` +
      `    ${C.cyan}${flow.authorize_url}${C.reset}\n` +
      `  ${C.dim}Then paste the code Claude shows you.${C.reset}\n\n`,
  );
  openInBrowser(flow.authorize_url);
  let code: string;
  try {
    code = (await readVisible('  Code from claude.com: ')).trim();
  } catch (err) {
    if (!(err instanceof EndOfInputError)) throw err;
    // No terminal to paste into (an agent, CI, `</dev/null`): nothing is stored, so the exit code says so.
    process.stderr.write(
      `\n${status.err('stdin closed before a code arrived: Kortix stored no Claude login.')}\n` +
        `  ${C.dim}Run it in a terminal and paste the code, or pipe a token made with \`claude setup-token\`:${C.reset}\n` +
        `    printf %s "$TOKEN" | kortix providers login claude --token-stdin\n`,
    );
    return 1;
  }
  if (!code) return fail('No code entered. Run the command again.');
  try {
    return done(await ctx.client.post<ClaudeConnectedResponse>(`/workspaces/${ctx.projectId}/claude-subscription/login/complete`, { flow_id: flow.flow_id, code }));
  } catch (err) {
    return surfaceApiError(err);
  }
}

export async function providersLogin(provider: string | undefined, opts: CtxOpts): Promise<number> {
  if (!provider)
    return fail('Pass a provider: kortix providers login <openai|opencode|opencode-go|claude>');
  if (!OAUTH_PROVIDERS.has(provider)) {
    const keyHint = PROVIDER_ENV_VARS[provider]?.length
      ? `  ${C.dim}Try \`kortix providers set ${provider} <key>\` instead.${C.reset}\n`
      : '';
    process.stderr.write(
      `${status.err(`OAuth not supported for "${provider}". Supported: ${[...OAUTH_PROVIDERS].join(', ')}.`)}\n` +
        keyHint,
    );
    return 2;
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  await warnDataBoundary(ctx);

  // Kick off the device-code flow.
  let flow: OauthFlowStartResponse;
  try {
    flow = await ctx.client.post<OauthFlowStartResponse>(
      `/workspaces/${ctx.projectId}/oauth/${provider}/start`,
      {},
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  process.stdout.write(
    `\n  ${C.bold}Authorize ${provider}${C.reset}\n` +
      `  ${C.dim}Open this URL and enter the code:${C.reset}\n` +
      `    ${C.cyan}${flow.verification_url}${C.reset}\n` +
      `    code: ${C.bold}${flow.user_code}${C.reset}\n` +
      `  ${C.dim}Waiting for approval (Ctrl+C to cancel)…${C.reset}\n`,
  );
  openInBrowser(flow.verification_url);

  // Poll until success/failure/expiry.
  const deadline = flow.expires_at;
  let intervalMs = flow.interval_ms || 5000;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    let resp: OauthPollResponse;
    try {
      resp = await ctx.client.post<OauthPollResponse>(
        `/workspaces/${ctx.projectId}/oauth/${provider}/poll`,
        { flow_id: flow.flow_id },
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) continue;
      return surfaceApiError(err);
    }
    if (resp.status === 'success') {
      process.stdout.write(
        `\n${status.ok(`Authorized ${C.bold}${provider}${C.reset} on this workspace`)}\n`,
      );
      const exp = resp.credential.expires_in_ms;
      if (exp !== null) {
        process.stdout.write(
          `  ${C.dim}Token expires in ${formatDuration(exp)}; Kortix refreshes it before then.${C.reset}\n\n`,
        );
      } else {
        process.stdout.write('\n');
      }
      return 0;
    }
    if (resp.status === 'pending') {
      intervalMs = resp.next_poll_ms || intervalMs;
      continue;
    }
    if (resp.status === 'expired') {
      process.stderr.write(`${status.err('Authorization timed out. Run the command again.')}\n`);
      return 1;
    }
    if (resp.status === 'failed') {
      process.stderr.write(`${status.err(`Authorization failed: ${resp.error}`)}\n`);
      return 1;
    }
  }
  process.stderr.write(`${status.err('Authorization deadline passed.')}\n`);
  return 1;
}
