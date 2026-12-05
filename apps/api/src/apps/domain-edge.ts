/**
 * The edge that serves an App custom domain.
 *
 * Kortix Cloud (`cloudflare`): Cloudflare for SaaS on the Apps zone. Attaching
 * a hostname creates three things, each idempotent:
 *   1. a custom hostname: Cloudflare validates it over HTTP once the
 *      customer's CNAME points at the zone, and issues its certificate;
 *   2. a KV entry `<hostname>` -> `<environment>` (dev | staging | prod |
 *      preview): the apps-router Worker reads it to pick the API it forwards
 *      to, because a custom hostname carries no environment prefix;
 *   3. a Worker route `<hostname>/*` to the apps-router Worker. A per-hostname
 *      route instead of `*\/*`: a catch-all route would also run the Worker for
 *      every other host on the zone. A zone holds 1,000 routes.
 *
 * Self-host and local (`direct`): no edge to configure. The operator's Caddy
 * issues the certificate on demand once `/v1/edge/tls-check` accepts the
 * hostname (a domain whose ownership is proven), and the API matches the real
 * Host header.
 */
import { config } from '../config';
import { appsBaseDomain, appsLocalMode } from './hostnames';
import { appDirectEdgeMode } from './public-proxy-edge';

export type EdgeHostnameState =
  | { state: 'active' }
  | { state: 'pending'; detail: string | null }
  | { state: 'failed'; detail: string };

export class DomainEdgeError extends Error {
  constructor(
    readonly code: 'app_domain_taken' | 'app_domain_edge_unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'DomainEdgeError';
  }
}

export interface DomainEdge {
  readonly kind: 'cloudflare' | 'direct';
  /** Make the edge serve `hostname` for this environment. Returns the edge's id for it. */
  attach(hostname: string): Promise<{ edgeHostnameId: string | null }>;
  /** Where the edge is with `hostname`: its DNS and certificate. */
  status(hostname: string, edgeHostnameId: string | null): Promise<EdgeHostnameState>;
  /** Stop serving `hostname`. A hostname the edge no longer holds is not an error. */
  detach(hostname: string, edgeHostnameId: string | null): Promise<void>;
}

/* ─── Cloudflare for SaaS ───────────────────────────────────────────────── */

const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4';
const CLOUDFLARE_TIMEOUT_MS = 15_000;
/** Cloudflare's error code for a custom hostname that already exists on the zone. */
const DUPLICATE_CUSTOM_HOSTNAME = 1406;
const SSL_SETTINGS = { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } as const;

interface CloudflareEnvelope<T> {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: T;
}

interface CustomHostname {
  id: string;
  hostname: string;
  status: string;
  verification_errors?: string[];
  ssl?: { status?: string; validation_errors?: Array<{ message?: string }> };
}

export interface CloudflareEdgeSettings {
  apiToken: string;
  zoneId: string;
  accountId: string;
  kvNamespaceId: string;
  worker: string;
  environment: string;
  fetchImpl?: typeof fetch;
}

class CloudflareApiError extends Error {
  constructor(readonly status: number, readonly codes: number[], message: string) {
    super(message);
  }
}

export function cloudflareDomainEdge(settings: CloudflareEdgeSettings): DomainEdge {
  const fetchImpl = settings.fetchImpl ?? fetch;
  const zone = `${CLOUDFLARE_API}/zones/${settings.zoneId}`;
  const kvKey = (hostname: string) =>
    `${CLOUDFLARE_API}/accounts/${settings.accountId}/storage/kv/namespaces/${settings.kvNamespaceId}/values/${encodeURIComponent(hostname)}`;

  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        headers: {
          authorization: `Bearer ${settings.apiToken}`,
          ...(init.body && typeof init.body === 'string' && init.body.startsWith('{') ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
        signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
      });
    } catch (error) {
      throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
    const body = await response.json().catch(() => null) as CloudflareEnvelope<T> | null;
    if (!response.ok || !body?.success) {
      const errors = body?.errors ?? [];
      throw new CloudflareApiError(
        response.status,
        errors.map((error) => error.code),
        errors.map((error) => `${error.code}: ${error.message}`).join('; ') || `HTTP ${response.status}`,
      );
    }
    return body.result;
  }

  async function kvGet(hostname: string): Promise<string | null> {
    const response = await fetchImpl(kvKey(hostname), {
      headers: { authorization: `Bearer ${settings.apiToken}` },
      signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare did not answer: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare KV answered HTTP ${response.status}`);
    return (await response.text()).trim() || null;
  }

  async function findCustomHostname(hostname: string): Promise<CustomHostname | null> {
    const found = await call<CustomHostname[]>(`${zone}/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
    return found.find((entry) => entry.hostname === hostname) ?? null;
  }

  async function ensureCustomHostname(hostname: string): Promise<CustomHostname> {
    try {
      return await call<CustomHostname>(`${zone}/custom_hostnames`, {
        method: 'POST',
        body: JSON.stringify({ hostname, ssl: SSL_SETTINGS }),
      });
    } catch (error) {
      if (!(error instanceof CloudflareApiError && error.codes.includes(DUPLICATE_CUSTOM_HOSTNAME))) throw error;
      // Already on the zone: an earlier attach of this environment that did not
      // finish. (Another environment's would have a KV entry, checked first.)
      const existing = await findCustomHostname(hostname);
      if (!existing) throw error;
      return existing;
    }
  }

  async function ensureRoute(hostname: string): Promise<void> {
    const pattern = `${hostname}/*`;
    const routes = await call<Array<{ id: string; pattern: string; script?: string }>>(`${zone}/workers/routes`);
    const existing = routes.find((route) => route.pattern === pattern);
    if (existing?.script === settings.worker) return;
    if (existing) {
      await call(`${zone}/workers/routes/${existing.id}`, { method: 'PUT', body: JSON.stringify({ pattern, script: settings.worker }) });
      return;
    }
    await call(`${zone}/workers/routes`, { method: 'POST', body: JSON.stringify({ pattern, script: settings.worker }) });
  }

  async function wrap<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof DomainEdgeError) throw error;
      throw new DomainEdgeError('app_domain_edge_unavailable', `Cloudflare refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    kind: 'cloudflare',
    attach: (hostname) => wrap(async () => {
      const owner = await kvGet(hostname);
      if (owner && owner !== settings.environment) {
        throw new DomainEdgeError('app_domain_taken', `${hostname} is connected to an App on another Kortix environment.`);
      }
      const custom = await ensureCustomHostname(hostname);
      // A certificate whose validation timed out restarts with the same settings.
      if (/_timed_out$|^expired$/.test(custom.ssl?.status ?? '')) {
        await call(`${zone}/custom_hostnames/${custom.id}`, { method: 'PATCH', body: JSON.stringify({ ssl: SSL_SETTINGS }) });
      }
      await call(kvKey(hostname), { method: 'PUT', body: settings.environment, headers: { 'content-type': 'text/plain' } });
      await ensureRoute(hostname);
      return { edgeHostnameId: custom.id };
    }),

    status: (hostname, edgeHostnameId) => wrap(async () => {
      const custom = edgeHostnameId
        ? await call<CustomHostname>(`${zone}/custom_hostnames/${edgeHostnameId}`).catch(async (error: unknown) => {
            if (error instanceof CloudflareApiError && error.status === 404) return findCustomHostname(hostname);
            throw error;
          })
        : await findCustomHostname(hostname);
      if (!custom) return { state: 'failed', detail: 'Cloudflare no longer holds this hostname. Verify again to reconnect it.' };
      return customHostnameState(custom);
    }),

    detach: (hostname, edgeHostnameId) => wrap(async () => {
      // The zone, its routes and its custom hostnames are shared by every
      // environment: never take down a hostname another environment holds.
      const owner = await kvGet(hostname);
      if (owner && owner !== settings.environment) return;
      const pattern = `${hostname}/*`;
      const routes = await call<Array<{ id: string; pattern: string }>>(`${zone}/workers/routes`);
      for (const route of routes.filter((entry) => entry.pattern === pattern)) {
        await call(`${zone}/workers/routes/${route.id}`, { method: 'DELETE' });
      }
      if (owner) await call(kvKey(hostname), { method: 'DELETE' });
      const custom = edgeHostnameId ? { id: edgeHostnameId } : await findCustomHostname(hostname);
      if (!custom) return;
      await call(`${zone}/custom_hostnames/${custom.id}`, { method: 'DELETE' }).catch((error: unknown) => {
        if (error instanceof CloudflareApiError && error.status === 404) return;
        throw error;
      });
    }),
  };
}

/** Cloudflare's hostname and certificate status, as one domain state. */
export function customHostnameState(custom: CustomHostname): EdgeHostnameState {
  const ssl = custom.ssl?.status ?? 'initializing';
  if (custom.status === 'active' && ssl === 'active') return { state: 'active' };
  if (custom.status === 'blocked' || custom.status === 'pending_blocked') {
    return { state: 'failed', detail: 'Cloudflare blocked this hostname.' };
  }
  if (/_timed_out$/.test(ssl) || ssl === 'expired') {
    const reason = custom.ssl?.validation_errors?.find((error) => error.message)?.message;
    return { state: 'failed', detail: `The certificate could not be issued (${ssl})${reason ? `: ${reason}` : ''}. Check the CNAME record, and any CAA record, then verify again.` };
  }
  if (custom.status === 'moved') return { state: 'pending', detail: 'The domain no longer points at Kortix. Check its CNAME record.' };
  const detail = custom.verification_errors?.find(Boolean)
    ?? custom.ssl?.validation_errors?.find((error) => error.message)?.message
    ?? (custom.status === 'active' ? `Issuing the certificate (${ssl}).` : 'Waiting for the CNAME record.');
  return { state: 'pending', detail };
}

/* ─── Direct (self-host, local) ─────────────────────────────────────────── */

export const directDomainEdge: DomainEdge = {
  kind: 'direct',
  attach: async () => ({ edgeHostnameId: null }),
  // The DNS check in domains.ts decides; Caddy issues the certificate on the first request.
  status: async () => ({ state: 'active' }),
  detach: async () => {},
};

/* ─── Selection ─────────────────────────────────────────────────────────── */

/**
 * The edge of this deployment, or null when it cannot serve custom domains:
 * a cloud environment without the Cloudflare settings.
 */
export function domainEdge(): DomainEdge | null {
  const token = config.KORTIX_APPS_DOMAINS_CLOUDFLARE_API_TOKEN;
  const zoneId = config.KORTIX_APPS_DOMAINS_CLOUDFLARE_ZONE_ID;
  const accountId = config.KORTIX_APPS_DOMAINS_CLOUDFLARE_ACCOUNT_ID;
  const kvNamespaceId = config.KORTIX_APPS_DOMAINS_KV_NAMESPACE_ID;
  if (token && zoneId && accountId && kvNamespaceId) {
    return cloudflareDomainEdge({
      apiToken: token,
      zoneId,
      accountId,
      kvNamespaceId,
      worker: config.KORTIX_APPS_DOMAINS_WORKER,
      environment: config.INTERNAL_KORTIX_ENV,
    });
  }
  if (appDirectEdgeMode() || appsLocalMode()) return directDomainEdge;
  return null;
}

/** The name customers point their domain's CNAME record at. */
export function domainCnameTarget(): string | null {
  const configured = config.KORTIX_APPS_DOMAINS_CNAME_TARGET?.trim().toLowerCase().replace(/\.$/, '');
  if (configured) return configured;
  if (appsLocalMode()) return 'cname.apps.localhost';
  const base = appsBaseDomain();
  return base ? `cname.${base}` : null;
}
