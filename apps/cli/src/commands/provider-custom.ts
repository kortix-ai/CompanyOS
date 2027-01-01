import type { CustomLlmProvider, ProjectSecret } from '../api/types.ts';

import { emitJson, fail, missing, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';

import { C, pad, status } from '../style.ts';

import { type CtxOpts, warnDataBoundary } from '../command-helpers.ts';

// ── custom OpenAI-compatible endpoints ────────────────────────────────────

export interface CustomFlags { name?: string; baseUrl?: string; models: string[]; keyStdin: boolean; importModels: boolean }

/** The key secret of a custom provider: `CUSTOM_<ID>_API_KEY` (the API's `customProviderSecretName`). */
function customSecretName(id: string): string {
  return `CUSTOM_${id.toUpperCase().replace(/-/g, '_')}_API_KEY`;
}

/** `--model id=Name` → `{ id, name }`; a bare id names itself. */
export function parseCustomModel(value: string): { id: string; name: string } {
  const eq = value.indexOf('=');
  if (eq === -1) return { id: value, name: value };
  const id = value.slice(0, eq);
  return { id, name: value.slice(eq + 1) || id };
}

export async function providersCustom(
  action: string | undefined,
  id: string | undefined,
  flags: CustomFlags,
  opts: CtxOpts,
  json: boolean,
  HELP: string,
): Promise<number> {
  if (action === 'ls' || action === 'list') return customLs(opts, json);
  if (action !== 'set' && action !== 'rm' && action !== 'remove') {
    process.stderr.write(`${status.err(`unknown subcommand "custom ${action ?? ''}"`)}\n\n${HELP}`);
    return 2;
  }
  if (!id) return missing('a custom provider id');
  if (action !== 'set') return customRm(id, opts);
  if (!flags.baseUrl) return fail('Pass --base-url <url> (the OpenAI-compatible API root, e.g. https://host/v1).');
  if (flags.models.length === 0 && !flags.importModels) {
    return fail('Pass at least one --model <model>[=<name>], or --import-models.');
  }

  let key: string | undefined;
  if (flags.keyStdin) {
    key = (await Bun.stdin.text()).trim();
    if (!key) return fail('--key-stdin read an empty key.');
  }
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  await warnDataBoundary(ctx);
  const base = `/workspaces/${ctx.projectId}/custom-providers`;
  let provider: CustomLlmProvider;
  try {
    if (key) {
      // The same write the web Custom form makes: the gateway spends the key,
      // the sandbox never sees it. Saved before the endpoint: the save reads
      // the endpoint's `GET /models` with it.
      await ctx.client.post<ProjectSecret>(`/workspaces/${ctx.projectId}/secrets`, {
        name: customSecretName(id),
        value: key,
        strategy: 'broker',
        consumer: 'llm_gateway',
      });
    }
    provider = await ctx.client.put<CustomLlmProvider>(`${base}/${encodeURIComponent(id)}`, {
      name: flags.name ?? id,
      base_url: flags.baseUrl,
      models: flags.models.map(parseCustomModel),
      ...(flags.importModels ? { import_models: true } : {}),
    });
    if (key) provider = { ...provider, has_key: true };
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson(provider);
    return 0;
  }
  process.stdout.write(
    `${status.ok(`Saved ${C.bold}${provider.id}${C.reset} → ${provider.base_url} (${provider.models.length} model${provider.models.length === 1 ? '' : 's'})`)}\n` +
      `  ${C.dim}${provider.has_key ? `Key: ${provider.secret_name}` : `No key. Add one: kortix providers custom set ${provider.id} … --key-stdin`}${C.reset}\n`,
  );
  return 0;
}

async function customLs(opts: CtxOpts, json: boolean): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  let providers: CustomLlmProvider[];
  try {
    ({ providers } = await ctx.client.get<{ providers: CustomLlmProvider[] }>(
      `/workspaces/${ctx.projectId}/custom-providers`,
    ));
  } catch (err) {
    return surfaceApiError(err);
  }
  if (json) {
    emitJson({ providers });
    return 0;
  }
  if (providers.length === 0) {
    process.stdout.write(
      `  ${C.dim}No custom providers. Try:${C.reset}\n` +
        `    ${C.cyan}kortix providers custom set my-llm --base-url https://host/v1 --model my-model --key-stdin${C.reset}\n`,
    );
    return 0;
  }
  const idW = Math.max(...providers.map((p) => p.id.length), 2);
  process.stdout.write(`  ${C.dim}${pad('ID', idW)}   KEY  ENDPOINT${C.reset}\n`);
  for (const p of providers) {
    const endpoint = p.configured
      ? `${p.base_url}  ${C.dim}${p.models.map((m) => m.id).join(', ')}${C.reset}`
      : `${C.dim}no endpoint (kortix providers custom set ${p.id} --base-url …)${C.reset}`;
    process.stdout.write(`  ${pad(p.id, idW)}   ${p.has_key ? 'yes' : 'no '}  ${endpoint}\n`);
  }
  return 0;
}

/**
 * Remove an endpoint and its key. The DELETE route drops only the definition;
 * the key is the project secret `secret_name` (`CUSTOM_<ID>_API_KEY`), deleted
 * through the secrets route like the web form does. The list says which of
 * the two exist: the secrets DELETE answers 200 either way.
 */
async function customRm(id: string, opts: CtxOpts): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}`;
  let provider: CustomLlmProvider | undefined;
  try {
    const { providers } = await ctx.client.get<{ providers: CustomLlmProvider[] }>(`${base}/custom-providers`);
    provider = providers.find((p) => p.id === id);
    if (provider?.configured) {
      await ctx.client.delete(`${base}/custom-providers/${encodeURIComponent(id)}`);
    }
    if (provider?.has_key) {
      await ctx.client.delete(`${base}/secrets/${encodeURIComponent(provider.secret_name)}`);
    }
  } catch (err) {
    return surfaceApiError(err);
  }
  if (!provider || (!provider.configured && !provider.has_key)) {
    process.stdout.write(`  ${C.dim}Nothing to remove for "${id}".${C.reset}\n`);
    return 0;
  }
  const key = provider.has_key ? `${C.bold}${provider.secret_name}${C.reset}` : '';
  process.stdout.write(
    `${status.ok(
      provider.configured
        ? `Removed custom provider ${C.bold}${id}${C.reset}${key ? ` and its key ${key}` : ''}`
        : `Removed key ${key}`,
    )}\n`,
  );
  return 0;
}
