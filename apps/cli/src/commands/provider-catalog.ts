import { CATALOG, isProviderAuthSatisfied, primaryAuthEnvVars } from '@kortix/llm-catalog';

// ── provider → required project-secret(s) for the API-key flow ────────────
// Sourced from @kortix/llm-catalog's Kortix-owned auth requirement — NOT the
// raw models.dev env list, which for some providers (Bedrock) includes an
// auth method (SigV4 access keys) Kortix's transport doesn't implement. See
// packages/llm-catalog/src/auth-requirements.ts for the full rationale; this
// is the single declaration the web connect modal, the connected-provider
// gate, and this CLI all derive from, so they can't drift.
//
// Every provider here has exactly one required method today. All but bedrock
// need one secret (`set <provider> <key>`); bedrock needs two (bearer token
// + region), handled specially in providersSet/providersRm below.
export const PROVIDER_CATALOG_ID: Record<string, string> = {
  anthropic: 'anthropic',
  openai: 'openai',
  openrouter: 'openrouter',
  google: 'google',
  groq: 'groq',
  xai: 'xai',
  deepseek: 'deepseek',
  mistral: 'mistral',
  opencode: 'opencode',
  'opencode-go': 'opencode-go',
  bedrock: 'amazon-bedrock',
  platinum: 'platinum',
};

export const PROVIDER_ENV_VARS: Record<string, string[]> = Object.fromEntries(
  Object.entries(PROVIDER_CATALOG_ID).map(([cliName, catalogId]) => {
    const catalogProvider = CATALOG.providers.find((p) => p.id === catalogId);
    return [cliName, catalogProvider ? primaryAuthEnvVars(catalogProvider) : []];
  }),
);

/** ANY-OF-methods (single method for every CLI-known provider today), ALL-
 *  OF-vars-within-it — same predicate `use-connected-providers.ts` uses in
 *  the web modal, so `providers ls` never disagrees with it. */
export function isProviderConnected(envVars: string[], secretNames: Set<string>): boolean {
  return (
    envVars.length > 0 &&
    isProviderAuthSatisfied({ methods: [{ envVars }] }, (v) => secretNames.has(v))
  );
}
