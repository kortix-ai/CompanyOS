/**
 * Kortix's own agent-identity MCP servers: today Kortix Vault, the password
 * manager and authenticator an agent uses as its own. Served by this API in-process, like the
 * Google servers (../google/host.ts): `../egress.ts` hands every request for
 * {@link KORTIX_AGENT_MCP_ORIGIN} to `dispatchKortixAgentMcp`, and the name
 * does not resolve in DNS, so a request that bypassed the egress fails closed.
 *
 * They are ordinary `mcp` connectors: grants, tool rules, approvals, held
 * calls and the audit log apply as for any connector. Each account's
 * credential is its own encrypted state (./state.ts); the model never sees it.
 */

export const KORTIX_AGENT_MCP_ORIGIN = 'https://agent.mcp.kortix.com';

/**
 * Who calls, as the gateway knows it: the calling session, and the person the
 * call acts for. The gateway sets both on every request to these servers,
 * after any header a connector declares, so a caller can never name another
 * session or person. A server scopes what it keeps by them (each agent's own
 * key ring). Empty when the call has no session or no person.
 */
export const KORTIX_CALLER_SESSION_HEADER = 'x-kortix-caller-session';
export const KORTIX_CALLER_USER_HEADER = 'x-kortix-caller-user';

export const KORTIX_AGENT_SERVICES = ['vault'] as const;
export type KortixAgentService = (typeof KORTIX_AGENT_SERVICES)[number];

const SERVICE_SET: ReadonlySet<string> = new Set(KORTIX_AGENT_SERVICES);

/** Earlier names of a service: the Vault was Kortix Vault until 2026-12-02. */
const SERVICE_ALIASES: Readonly<Record<string, KortixAgentService>> = { authenticator: 'vault' };

/** The connector slug each service installs as. */
export const KORTIX_AGENT_SLUGS: Record<KortixAgentService, string> = {
  vault: 'kortix_vault',
};

export function kortixAgentMcpUrl(service: KortixAgentService): string {
  return `${KORTIX_AGENT_MCP_ORIGIN}/${service}`;
}

/** The service a Kortix agent MCP URL names, or `null` for any other URL. */
export function kortixAgentServiceForUrl(url: string | URL): KortixAgentService | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.origin !== KORTIX_AGENT_MCP_ORIGIN || parsed.search || parsed.hash) return null;
  const service = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (SERVICE_SET.has(service)) return service as KortixAgentService;
  return SERVICE_ALIASES[service] ?? null;
}
