import { formatDuration } from '../command-helpers.ts';
import { CLAUDE_CLI_PROVIDER, OAUTH_PROVIDERS } from './provider-credentials.ts';
import { emptyOnEnd } from '../prompts.ts';
import { CATALOG, primaryAuthEnvVars } from '@kortix/llm-catalog';
import { type AccountSecretResource, connectionAccessSummary, providerKeyAccessFields } from '@kortix/sdk';
import { formatRelative } from '@kortix/shared';

import { ApiError } from '../api/client.ts';
import type { OauthListResponse, ProjectSecret } from '../api/types.ts';

import { emitJson, fail, missing, query, resolveAccountContext, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';
import { resolveProjectId } from '../project-link.ts';
import { readSecret, readVisible } from '../prompts.ts';
import { C, pad, status } from '../style.ts';

import { type CtxOpts, type ProjectCtx, warnDataBoundary } from '../command-helpers.ts';
import { PROVIDER_CATALOG_ID, PROVIDER_ENV_VARS, isProviderConnected } from './provider-catalog.ts';

// ── provider keys (named accounts) ────────────────────────────────────────
// The web Models panel (Models → Providers) lists named provider accounts,
// `kortix.account_secret_resources`. `set`, `rm` and `ls` use them, as the web
// and the TUI do. `ls` and `rm` also read the legacy workspace secrets
// (`/workspaces/:id/secrets`) a server older than the one store may hold.

/** The server's limit on a provider key's label (`secret-resources.ts` Create). */
export const LABEL_MAX = 100;

/** A provider key or login as `GET /workspaces/:id/secret-resources` lists it (never its value). */
type NamedAccount = Pick<
  AccountSecretResource,
  'secret_id' | 'label' | 'provider_id' | 'name' | 'access_mode' | 'created_by' | 'granted_user_ids' | 'verification'
  | 'paused_at' | 'usage_limit_percent'
>;

interface NamedAccounts {
  accounts: NamedAccount[];
  /** The caller's user id: who "you" is in each key's access. */
  viewerId: string;
}

/** Every provider key and login the web Models panel lists, and the caller. */
async function listNamedAccounts(ctx: ProjectCtx): Promise<NamedAccounts> {
  const [me, list] = await Promise.all([
    ctx.client.get<{ user_id: string }>('/me'),
    ctx.client.get<{ secrets: NamedAccount[] }>(
      `/workspaces/${ctx.projectId}/secret-resources${query({ project_id: ctx.projectId })}`,
    ),
  ]);
  return { accounts: list.secrets, viewerId: me.user_id };
}

/** Who can use a provider key, in the words of the web's access choices. */
function accessText(account: NamedAccount, viewerId: string): string {
  const access = connectionAccessSummary(account, viewerId);
  if (access.kind === 'project') return 'everyone in this workspace';
  if (access.kind === 'you') return 'only you';
  if (access.kind === 'owner') return 'only the person who added it';
  return `${access.count} member${access.count === 1 ? '' : 's'}`;
}

/** A key's or login's own controls, as the web card says them: paused, or the usage limit. Empty: neither. */
function controlText(account: NamedAccount): string {
  if (account.paused_at) return 'paused';
  return account.usage_limit_percent ? `stops at ${account.usage_limit_percent}%` : '';
}

/** The CLI name of a stored provider id (`amazon-bedrock` → `bedrock`); other ids as stored. */
function cliProviderName(providerId: string): string {
  return Object.entries(PROVIDER_CATALOG_ID).find(([, id]) => id === providerId)?.[0] ?? providerId;
}

const quoted = (label: string) => `"${label}"`;

export function parseUsageLimit(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value.toLowerCase() === 'off') return null;
  if (!/^\d{1,2}$/.test(value)) return undefined;
  const percent = Number(value);
  return percent >= 1 && percent <= 99 ? percent : undefined;
}

/**
 * `pause`, `resume` and `limit`: one PATCH to the key or login named by its label (any case) or
 * id, among the ones Models → Providers lists. Two with one label: the ids say which.
 */
export async function providersControl(
  target: string | undefined,
  controls: { paused?: boolean; usage_limit_percent?: number | null },
  opts: CtxOpts,
  json: boolean,
): Promise<number> {
  if (!target?.trim()) return fail('name the key or account: its label under Models → Providers, or its id');
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  let named: NamedAccounts;
  try {
    named = await listNamedAccounts(ctx);
  } catch (err) {
    return surfaceApiError(err);
  }
  const accounts = named.accounts.filter((a) => a.provider_id);
  const byId = accounts.filter((a) => a.secret_id === target);
  const matches = byId.length ? byId : accounts.filter((a) => a.label.toLowerCase() === target.trim().toLowerCase());
  if (matches.length !== 1) {
    const listed = (matches.length ? matches : accounts)
      .map((a) => `  ${a.secret_id}  ${cliProviderName(a.provider_id!)}  ${quoted(a.label)}`).join('\n');
    process.stderr.write(`${status.err(matches.length
      ? `${matches.length} keys or accounts are named ${quoted(target)}. Name one by its id:`
      : `No provider key or account named ${quoted(target)}.${accounts.length ? ' These exist:' : ''}`)}\n${listed ? `${listed}\n` : ''}`);
    return 1;
  }
  const account = matches[0]!;
  let saved: NamedAccount;
  try {
    saved = await ctx.client.patch<NamedAccount>(`/workspaces/${ctx.projectId}/secret-resources/${encodeURIComponent(account.secret_id)}`, controls);
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(saved);
    return 0;
  }
  const name = quoted(account.label);
  const said = controls.paused === true ? `Paused ${name}. The gateway skips it until you run \`kortix providers resume ${quoted(account.label)}\`.`
    : controls.paused === false ? `Resumed ${name}. The gateway uses it again.`
      : controls.usage_limit_percent ? `${name} stops at ${controls.usage_limit_percent}% of its 5-hour or weekly window, and serves again when that window resets.`
        : `${name} has no usage limit.`;
  process.stdout.write(`${status.ok(said)}\n`);
  return 0;
}

interface StoredAccount { secret_id: string; label: string; provider_id: string | null; cooldown_until: string | null }

/** ChatGPT connections are stored under the `codex` provider id. */
const RETRY_ALIASES: Record<string, string> = { openai: 'codex', chatgpt: 'codex' };

/** The stored accounts still resting after a provider limit, optionally of one provider. */
export function coolingSecrets<T extends StoredAccount>(rows: T[], provider: string | undefined, now = Date.now()): T[] {
  const want = provider ? (RETRY_ALIASES[provider] ?? provider) : undefined;
  return rows.filter((row) => row.cooldown_until && Date.parse(row.cooldown_until) > now && (!want || row.provider_id === want));
}

export async function providersRetry(provider: string | undefined, accountArg: string | undefined, opts: CtxOpts, json: boolean): Promise<number> {
  const ctx = resolveAccountContext({ workspaceArg: opts.projectArg, accountArg, hostArg: opts.hostArg });
  if (!ctx) return 1;
  const base = `/workspaces/${encodeURIComponent(ctx.accountId)}/secret-resources`;
  // Without project_id the list holds only account-wide rows; an OAuth login
  // (ChatGPT, OpenCode) is stored on its project. Optional: no project, no filter.
  const projectId = resolveProjectId(opts.projectArg, { hostArg: opts.hostArg });
  let rows: StoredAccount[];
  try {
    rows = (await ctx.client.get<{ secrets: StoredAccount[] }>(`${base}${query({ project_id: projectId ?? undefined })}`)).secrets;
  } catch (err) {
    return surfaceApiError(err);
  }
  const cooling = coolingSecrets(rows, provider);
  const retried: string[] = [];
  for (const row of cooling) {
    try {
      await ctx.client.post(`${base}/${encodeURIComponent(row.secret_id)}/retry`, {});
      retried.push(row.secret_id);
    } catch (err) {
      return surfaceApiError(err);
    }
  }
  if (json) {
    emitJson({ retried });
    return 0;
  }
  if (!cooling.length) {
    process.stdout.write(`${status.ok(`No ${provider ? `${provider} ` : ''}account is cooling down.`)}\n`);
    return 0;
  }
  for (const row of cooling) process.stdout.write(`${status.ok(`${row.label} (${row.provider_id}) is usable again.`)}\n`);
  return 0;
}

/** The plan usage a subscription login reports (`usage` on a listed secret resource). */
export interface PlanUsage {
  windows: Array<{ id: string; window_minutes: number | null; used_percent: number; resets_at: string | null }>;
  limited: boolean;
  observed_at: string;
}

/** Who a subscription login signs in as (`provider_account` on a listed secret resource). */
export interface PlanAccount { email: string | null; plan: string | null }

/** `person@example.test · Pro`, leaving out an email the label already shows; null when the provider says nothing. */
export function planAccountText(account: PlanAccount | null | undefined, label: string): string | null {
  if (!account) return null;
  const email = account.email && !label.toLowerCase().includes(account.email.toLowerCase()) ? account.email : null;
  const plan = account.plan ? `${account.plan[0]!.toUpperCase()}${account.plan.slice(1)}` : null;
  return [email, plan].filter(Boolean).join(' · ') || null;
}

const USAGE_PROVIDERS: Record<string, string> = {
  openai: 'codex', chatgpt: 'codex', codex: 'codex', claude: 'claude-agent', 'claude-agent': 'claude-agent',
};
const SUBSCRIPTION_PROVIDER_IDS = new Set(Object.values(USAGE_PROVIDERS));

function usageWindowName(id: string): string {
  if (id === 'five_hour') return '5-hour';
  if (id === 'weekly') return 'Weekly';
  const model = /^(?:seven_day|7d)_([a-z]+)$/.exec(id)?.[1];
  return model ? `Weekly ${model[0]!.toUpperCase()}${model.slice(1)}` : id;
}

function usageResetText(iso: string, now: number): string {
  const at = new Date(iso);
  const sameDay = new Date(now).toDateString() === at.toDateString();
  const options: Intl.DateTimeFormatOptions = sameDay ? { hour: '2-digit', minute: '2-digit' }
    : at.getTime() - now < 6 * 86_400_000 ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat(undefined, options).format(at);
}

/** One line per plan window: name, a 10-cell bar, the share used, and the reset. */
export function planUsageLines(usage: PlanUsage | null | undefined, now = Date.now()): string[] {
  if (!usage?.windows.length) return ['  Usage appears after the first request.'];
  return usage.windows.map((window) => {
    const cells = Math.round(Math.min(100, window.used_percent) / 10);
    const bar = `${'█'.repeat(cells)}${'░'.repeat(10 - cells)}`;
    const full = window.used_percent >= 100 || (usage.limited && window.used_percent >= 90);
    const reset = window.resets_at && Date.parse(window.resets_at) > now ? usageResetText(window.resets_at, now) : null;
    const tail = full ? `limit reached${reset ? `, resets ${reset}` : ''}` : reset ? `resets ${reset}` : '';
    return `  ${usageWindowName(window.id).padEnd(13)} ${bar} ${`${Math.round(window.used_percent)}%`.padStart(4)}  ${tail}`.trimEnd();
  });
}

export async function providersUsage(provider: string | undefined, accountArg: string | undefined, opts: CtxOpts, json: boolean): Promise<number> {
  const want = provider ? USAGE_PROVIDERS[provider] : undefined;
  if (provider && !want) return fail(`"${provider}" has no plan usage. Use openai, chatgpt, codex or claude.`);
  const ctx = resolveAccountContext({ workspaceArg: opts.projectArg, accountArg, hostArg: opts.hostArg });
  if (!ctx) return 1;
  const base = `/workspaces/${encodeURIComponent(ctx.accountId)}/secret-resources`;
  const projectId = resolveProjectId(opts.projectArg, { hostArg: opts.hostArg });
  let rows: Array<StoredAccount & { usage?: PlanUsage | null; provider_account?: PlanAccount | null }>;
  try {
    rows = (await ctx.client.get<{ secrets: Array<StoredAccount & { usage?: PlanUsage | null; provider_account?: PlanAccount | null }> }>(`${base}${query({ project_id: projectId ?? undefined })}`)).secrets;
  } catch (err) {
    return surfaceApiError(err);
  }
  const logins = rows.filter((row) => row.provider_id && SUBSCRIPTION_PROVIDER_IDS.has(row.provider_id) && (!want || row.provider_id === want));
  const accounts = await Promise.all(logins.map(async (row) => {
    // A refresh the server cannot make keeps the snapshot the list carried.
    const fresh = await ctx.client.post<{ usage: PlanUsage | null; provider_account?: PlanAccount | null }>(`${base}/${encodeURIComponent(row.secret_id)}/usage`, {})
      .catch(() => null);
    return {
      secret_id: row.secret_id, label: row.label, provider_id: row.provider_id,
      provider_account: fresh?.provider_account ?? row.provider_account ?? null,
      usage: fresh?.usage ?? row.usage ?? null,
    };
  }));
  if (json) {
    emitJson({ accounts });
    return 0;
  }
  if (!accounts.length) {
    process.stdout.write(`No ${provider ? `${provider} ` : 'ChatGPT or Claude '}login is connected. Run \`kortix providers login openai\` or \`kortix providers login claude\`.\n`);
    return 0;
  }
  for (const account of accounts) {
    const who = planAccountText(account.provider_account, account.label);
    process.stdout.write(`${C.bold}${account.label}${C.reset} ${C.dim}(${[account.provider_id === 'codex' ? 'ChatGPT' : 'Claude', who].filter(Boolean).join(' · ')})${C.reset}\n`);
    process.stdout.write(`${planUsageLines(account.usage).join('\n')}\n`);
  }
  return 0;
}

export function providersCatalog(search: string | undefined, json: boolean): number {
  const query = (search ?? '').trim().toLowerCase();
  const providers = CATALOG.providers
    .filter((provider) => `${provider.id} ${provider.name}`.toLowerCase().includes(query))
    .map((provider) => ({
      id: provider.id, name: provider.name,
      env: primaryAuthEnvVars(provider), doc: provider.doc,
    }));
  if (json) emitJson({ providers });
  else {
    for (const provider of providers) {
      process.stdout.write(`${provider.id}  ${provider.name}  ${provider.env.join(' + ') || '(no API-key secrets)'}\n`);
    }
    if (!providers.length) process.stdout.write('No providers match your search.\n');
  }
  return 0;
}

export async function providersLs(opts: CtxOpts, json = false): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;

  let oauthList: OauthListResponse;
  let secrets: { items: ProjectSecret[] };
  let named: NamedAccounts;
  try {
    [oauthList, secrets, named] = await Promise.all([
      ctx.client.get<OauthListResponse>(`/workspaces/${ctx.projectId}/oauth`),
      ctx.client.get<{ items: ProjectSecret[] }>(`/workspaces/${ctx.projectId}/secrets`),
      listNamedAccounts(ctx),
    ]);
  } catch (err) {
    return surfaceApiError(err);
  }
  // Every provider key and login the Models panel lists; null-provider rows are not provider credentials.
  const accounts = named.accounts.filter((a) => a.provider_id);

  if (json) {
    emitJson({ oauth: oauthList.items, secrets: secrets.items, accounts });
    return 0;
  }

  process.stdout.write('\n');
  const setSecretNames = new Set(secrets.items.map((s) => s.name));

  if (oauthList.items.length === 0 && setSecretNames.size === 0 && accounts.length === 0) {
    process.stdout.write(
      `  ${C.dim}No providers configured. Try:${C.reset}\n` +
        `    ${C.cyan}kortix providers login openai${C.reset}\n` +
        `    ${C.cyan}kortix providers set anthropic sk-ant-...${C.reset}\n\n`,
    );
    return 0;
  }

  if (oauthList.items.length > 0) {
    process.stdout.write(`  ${C.bold}OAuth${C.reset}\n`);
    const nameW = Math.max(...oauthList.items.map((c) => c.provider_id.length), 14);
    process.stdout.write(
      `  ${C.dim}${pad('PROVIDER', nameW)}   EXPIRES IN     UPDATED${C.reset}\n`,
    );
    for (const c of oauthList.items) {
      const expIn = c.expires_in_ms === null ? 'never' : formatDuration(c.expires_in_ms);
      // `dateFallback: {}` prints the locale's numeric date (9/25/2026) past 30 days.
      const ts = formatRelative(c.updated_at, { dateFallback: {} });
      process.stdout.write(
        `  ${pad(c.provider_id, nameW)}   ${pad(expIn, 13)}  ${C.faded}${ts}${C.reset}\n`,
      );
    }
    process.stdout.write('\n');
  }

  if (accounts.length > 0) {
    const rows = accounts
      .map((a) => ({ provider: cliProviderName(a.provider_id!), label: a.label, access: accessText(a, named.viewerId), state: controlText(a) }))
      .sort((x, y) => x.provider.localeCompare(y.provider) || x.label.localeCompare(y.label));
    process.stdout.write(`  ${C.bold}Provider keys and accounts${C.reset} ${C.dim}(web: Models → Providers)${C.reset}\n`);
    const nameW = Math.max(...rows.map((r) => r.provider.length), 14);
    const labelW = Math.max(...rows.map((r) => r.label.length), 5);
    const accessW = Math.max(...rows.map((r) => r.access.length), 14);
    const stated = rows.some((r) => r.state);
    process.stdout.write(`  ${C.dim}${pad('PROVIDER', nameW)}   ${pad('LABEL', labelW)}   ${stated ? `${pad('WHO CAN USE IT', accessW)}   STATE` : 'WHO CAN USE IT'}${C.reset}\n`);
    for (const r of rows) {
      const access = stated ? `${pad(r.access, accessW)}   ${r.state}` : r.access;
      process.stdout.write(`  ${pad(r.provider, nameW)}   ${pad(r.label, labelW)}   ${C.dim}${access}${C.reset}\n`);
    }
    process.stdout.write('\n');
  }

  const keyRows: Array<{ provider: string; env: string }> = [];
  // An OpenCode login is stored as the provider's key secret; list it once, as OAuth.
  const oauthIds = new Set(oauthList.items.map((c) => c.provider_id));
  for (const [provider, envVars] of Object.entries(PROVIDER_ENV_VARS)) {
    if (!oauthIds.has(provider) && isProviderConnected(envVars, setSecretNames)) {
      keyRows.push({ provider, env: envVars.join(' + ') });
    }
  }
  if (keyRows.length > 0) {
    // The Models panel does not list these secrets.
    process.stdout.write(
      `  ${C.bold}API keys${C.reset} ${C.dim}(legacy workspace secrets, shared with everyone; not under Models → Providers)${C.reset}\n`,
    );
    const nameW = Math.max(...keyRows.map((r) => r.provider.length), 14);
    for (const r of keyRows) {
      process.stdout.write(`  ${pad(r.provider, nameW)}   ${C.dim}${r.env}${C.reset}\n`);
    }
    process.stdout.write('\n');
  }

  return 0;
}

interface SetFlags { region?: string; label?: string; private: boolean }

export async function providersSet(
  provider: string | undefined,
  key: string | undefined,
  flags: SetFlags,
  opts: CtxOpts,
): Promise<number> {
  if (!provider) return fail('Pass a provider: kortix providers set <provider> [<key>]');
  const envVars = PROVIDER_ENV_VARS[provider];
  if (!envVars || envVars.length === 0) {
    process.stderr.write(
      `${status.err(`Unknown provider "${provider}".`)}\n` +
        `  ${C.dim}Known: ${Object.keys(PROVIDER_ENV_VARS).join(', ')}${C.reset}\n` +
        `  ${C.dim}Or set a custom env directly: \`kortix secrets set NAME=value\`${C.reset}\n`,
    );
    return 2;
  }
  // A provider key holds ONE value. Bedrock needs two (bearer token + region),
  // so it cannot be one provider key today (the web keeps it on the workspace-
  // secret form too) and stays two legacy workspace secrets.
  const single = envVars.length === 1;
  if (!single && (flags.private || flags.label !== undefined)) {
    return fail(`${provider} is saved as workspace secrets, shared with everyone in this workspace: --private and --label do not apply.`);
  }
  const regionFlag = flags.region;

  // bedrock is the one provider needing two values (bearer token + region) —
  // every other provider stays the plain single-key flow below.
  const values: Record<string, string> = {};
  if (envVars.length === 1) {
    const envVar = envVars[0]!;
    const value = key || (await emptyOnEnd(readSecret(`Enter ${envVar} (input hidden): `)));
    if (!value) {
      process.stderr.write(`${status.err('Empty value — aborting.')}\n`);
      return 1;
    }
    values[envVar] = value;
  } else {
    const [tokenVar, regionVar] = envVars; // ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION']
    const token = key || (await emptyOnEnd(readSecret(`Enter ${tokenVar} (input hidden): `)));
    if (!token) {
      process.stderr.write(`${status.err('Empty value — aborting.')}\n`);
      return 1;
    }
    let region = regionFlag;
    if (!region && process.stdin.isTTY) {
      region = await emptyOnEnd(readVisible(`Enter ${regionVar} (e.g. us-east-1): `));
    }
    if (!region) {
      process.stderr.write(
        `${status.err(`${provider} also needs a region: pass --region <region>.`)}\n` +
          `  ${C.dim}Example: kortix providers set bedrock <token> --region us-east-1${C.reset}\n`,
      );
      return 2;
    }
    values[tokenVar!] = token;
    values[regionVar!] = region;
  }

  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  await warnDataBoundary(ctx);

  if (single) {
    let named: NamedAccounts;
    try {
      named = await listNamedAccounts(ctx);
    } catch (err) {
      return surfaceApiError(err);
    }
    const [envVar, value] = Object.entries(values)[0]!;
    return saveProviderKey(ctx, named, { provider, envVar, value, label: flags.label, private: flags.private });
  }

  try {
    for (const [name, value] of Object.entries(values)) {
      // `kortix providers set` is the BYOK model-credential command — it KNOWS
      // this value is a provider key, so it says so. It used to omit the pair
      // and lean on the server inferring "model credential" from the secret's
      // NAME, which is a guess the server has no business making: models.dev
      // claims `GITHUB_TOKEN` for `github-copilot`, so an ordinary GitHub PAT
      // was classified as a Copilot key and withheld from the sandbox.
      // The API files it as the workspace's named "Workspace key" (one store
      // for provider keys); a Bedrock region lands next to its key there.
      await ctx.client.post<ProjectSecret>(`/workspaces/${ctx.projectId}/secrets`, {
        name,
        value,
        strategy: 'broker',
        consumer: 'llm_gateway',
      });
    }
  } catch (err) {
    return surfaceApiError(err);
  }
  process.stdout.write(
    `\n${status.ok(`Saved ${C.bold}${Object.keys(values).join(', ')}${C.reset} for ${C.bold}${provider}${C.reset}`)}\n` +
      `  ${C.dim}Saved as a workspace key, shared with everyone in this workspace. Listed in the web under Models → Providers.${C.reset}\n` +
      `  ${C.dim}The LLM gateway uses it; the key never enters a sandbox.${C.reset}\n\n`,
  );
  return 0;
}

interface ProviderKeyInput {
  provider: string;
  envVar: string;
  value: string;
  label?: string;
  private: boolean;
}

/**
 * Save one provider key the way the web Models panel does. A key of the
 * caller's with the same provider and label gets the new value (the legacy
 * secret was an upsert too) and keeps its access; `--private` narrows it.
 * Otherwise a new key: everyone in the workspace by default, only the caller
 * with `--private` (the API grants the creator itself).
 */
async function saveProviderKey(ctx: ProjectCtx, named: NamedAccounts, input: ProviderKeyInput): Promise<number> {
  const providerId = PROVIDER_CATALOG_ID[input.provider]!;
  const providerName = CATALOG.providers.find((p) => p.id === providerId)?.name ?? input.provider;
  const label = input.label ?? `${providerName} key`;
  const base = `/workspaces/${ctx.projectId}/secret-resources`;
  const mine = named.accounts.filter((a) => a.provider_id === providerId && a.created_by === named.viewerId);
  const existing = mine.find((a) => a.label === label);
  let saved: NamedAccount;
  try {
    if (existing) {
      const path = `${base}/${encodeURIComponent(existing.secret_id)}`;
      saved = await ctx.client.put<NamedAccount>(`${path}/value`, { value: input.value });
      if (input.private && connectionAccessSummary(saved, named.viewerId).kind !== 'you') {
        saved = await ctx.client.put<NamedAccount>(`${path}/access`, { mode: 'members', user_ids: [] });
      }
    } else {
      saved = await ctx.client.post<NamedAccount>(base, {
        project_id: ctx.projectId,
        ...providerKeyAccessFields(input.private ? 'private' : 'project', []),
        provider_id: providerId,
        name: input.envVar,
        label,
        value: input.value,
        consumer: 'llm_gateway',
        strategy: 'broker',
      });
    }
  } catch (err) {
    // A workspace-wide key needs `project.secret.write`. Never fall back to a
    // private key on the caller's behalf: say how to ask for one.
    if (!existing && !input.private && err instanceof ApiError && err.status === 403) {
      process.stderr.write(
        `${status.err(err.message || 'Forbidden')}\n` +
          `  Sharing a key with everyone in this workspace needs the project.secret.write permission.\n` +
          `  To save it for only you, run the command again with ${C.cyan}--private${C.reset}.\n`,
      );
      return 1;
    }
    return surfaceApiError(err);
  }
  const who =
    connectionAccessSummary(saved, named.viewerId).kind === 'you'
      ? 'Only you can use it.'
      : `Shared with ${accessText(saved, named.viewerId)}.`;
  const others = mine.filter((a) => a.secret_id !== saved.secret_id);
  // The API checked the key with one cheap call to the provider. A refused key
  // stays saved: the line says what the provider said.
  const check = saved.verification;
  const checked = !check
    ? ''
    : check.status === 'verified'
      ? `${status.ok(`${input.provider} accepted the key.`)}\n`
      : check.status === 'invalid'
        ? `${status.warn(`${input.provider} refused the key: ${check.message}`)}\n` +
          `  ${C.dim}Replace it with: printf %s "$KEY" | kortix providers set ${input.provider}${input.label ? ` --label ${quoted(input.label)}` : ''}${C.reset}\n`
        : `${status.info(`Not verified: ${check.message}`)}\n`;
  process.stdout.write(
    `\n${status.ok(`${existing ? 'Replaced the value of' : 'Saved'} ${C.bold}${quoted(saved.label)}${C.reset} (${input.envVar}) for ${C.bold}${input.provider}${C.reset}`)}\n` +
      `  ${C.dim}${who} Listed in the web under Models → Providers.${C.reset}\n` +
      `  ${C.dim}The LLM gateway uses it; the key never enters a sandbox.${C.reset}\n` +
      checked +
      (!existing && others.length
        ? `  ${C.dim}Your other ${input.provider} key${others.length === 1 ? '' : 's'}: ${others.map((a) => quoted(a.label)).join(', ')}. ` +
          `To replace one, pass its --label.${C.reset}\n`
        : '') +
      '\n',
  );
  return 0;
}

export async function providersRm(provider: string | undefined, label: string | undefined, opts: CtxOpts): Promise<number> {
  if (!provider) return missing('a provider');
  if (provider === CLAUDE_CLI_PROVIDER && label !== undefined) {
    return fail('--label does not apply to claude: `kortix providers rm claude` deletes your Claude accounts.');
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  if (provider === CLAUDE_CLI_PROVIDER) {
    try {
      await ctx.client.delete(`/workspaces/${ctx.projectId}/claude-subscription`);
    } catch (err) {
      return surfaceApiError(err);
    }
    process.stdout.write(`${status.ok('Deleted your Claude accounts in this workspace')}\n  ${C.dim}Claude accounts others shared with you stay.${C.reset}\n`);
    return 0;
  }

  let named: NamedAccounts;
  try {
    named = await listNamedAccounts(ctx);
  } catch (err) {
    return surfaceApiError(err);
  }
  const providerId = PROVIDER_CATALOG_ID[provider];
  const keys = providerId ? named.accounts.filter((a) => a.provider_id === providerId) : [];
  if (label !== undefined) {
    const matches = keys.filter((a) => a.label === label);
    if (!matches.length) {
      process.stderr.write(
        `${status.err(`No ${provider} key is labeled ${quoted(label)}.`)}\n` +
          (keys.length ? `  ${C.dim}${provider} keys: ${keys.map((a) => quoted(a.label)).join(', ')}${C.reset}\n` : ''),
      );
      return 1;
    }
    const failed = await deleteProviderKeys(ctx, matches);
    if (failed !== null) return failed;
    process.stdout.write(`${status.ok(`Removed key ${C.bold}${quoted(label)}${C.reset} for ${C.bold}${provider}${C.reset}`)}\n`);
    return 0;
  }
  // Without --label: the caller's own keys. A key someone else added stays theirs to remove.
  const mine = keys.filter((a) => a.created_by === named.viewerId);
  const othersKeys = keys.filter((a) => !mine.includes(a));

  let removedOauth = false;
  const removedKeys: string[] = [];

  if (OAUTH_PROVIDERS.has(provider)) {
    try {
      await ctx.client.delete(`/workspaces/${ctx.projectId}/oauth/${provider}`);
      removedOauth = true;
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) {
        return surfaceApiError(err);
      }
    }
  }

  let envVars = PROVIDER_ENV_VARS[provider] ?? [];
  // Only the legacy secrets that exist. Deleting one needs project.secret.write
  // even when it is missing, and a member who added only a private provider
  // key may lack it; that 403 would stop the removal of their own key.
  try {
    const { items } = await ctx.client.get<{ items: ProjectSecret[] }>(`/workspaces/${ctx.projectId}/secrets`);
    const stored = new Set(items.map((s) => s.name));
    envVars = envVars.filter((envVar) => stored.has(envVar));
  } catch (err) {
    return surfaceApiError(err);
  }
  for (const envVar of envVars) {
    try {
      await ctx.client.delete(`/workspaces/${ctx.projectId}/secrets/${envVar}`);
      removedKeys.push(envVar);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) {
        return surfaceApiError(err);
      }
    }
  }
  const failed = await deleteProviderKeys(ctx, mine);
  if (failed !== null) return failed;

  const stays = othersKeys.length
    ? `  ${C.dim}Keys others added stay: ${othersKeys.map((a) => quoted(a.label)).join(', ')}. ` +
      `To remove one, pass --label <label>.${C.reset}\n`
    : '';
  if (!removedOauth && removedKeys.length === 0 && mine.length === 0) {
    process.stdout.write(`  ${C.dim}Nothing to remove for "${provider}".${C.reset}\n${stays}`);
    return 0;
  }
  const parts: string[] = [];
  if (removedOauth) parts.push('OAuth credential');
  if (removedKeys.length > 0)
    parts.push(`secret${removedKeys.length > 1 ? 's' : ''} ${removedKeys.join(', ')}`);
  if (mine.length > 0) parts.push(`key${mine.length > 1 ? 's' : ''} ${mine.map((a) => quoted(a.label)).join(', ')}`);
  process.stdout.write(
    `${status.ok(`Removed ${parts.join(' + ')} for ${C.bold}${provider}${C.reset}`)}\n${stays}`,
  );
  return 0;
}

/** Delete provider keys; one already gone (404) counts as deleted. The exit code of a failure, else null. */
async function deleteProviderKeys(ctx: ProjectCtx, keys: NamedAccount[]): Promise<number | null> {
  for (const key of keys) {
    try {
      await ctx.client.delete(`/workspaces/${ctx.projectId}/secret-resources/${encodeURIComponent(key.secret_id)}`);
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) return surfaceApiError(err);
    }
  }
  return null;
}
