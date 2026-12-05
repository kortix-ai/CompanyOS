/**
 * The on-demand-TLS gate a SELF-HOST's own reverse proxy calls before it issues
 * a certificate for a hostname.
 *
 * Kortix Cloud fronts its wildcard domains with a Cloudflare Worker and one
 * advanced certificate pack. A self-host has neither: it runs the bundled Caddy,
 * which issues a certificate PER HOSTNAME on first request via ACME HTTP-01
 * (`tls { on_demand }`) — so the operator needs only a `*.<domain>` DNS record,
 * not a wildcard certificate. Caddy requires a global `on_demand_tls { ask
 * <url> }` to bound that: before minting anything it GETs `<url>?domain=<host>`
 * and issues only on a 2xx. Without the gate, any hostname pointed at the box
 * could mint unbounded certificates and burn the ACME rate limit.
 *
 * Caddy allows exactly ONE global `ask`, and a self-host can serve two wildcard
 * families — deployed Apps (`*.apps.<domain>`) and sandbox previews
 * (`*.p.<domain>`). So one endpoint answers for both, dispatching on which
 * hostname family the domain belongs to. `/v1/apps/edge/tls-check` stays where
 * it is for instances whose Caddyfile still points at it.
 */
import { createRoute, z } from '@hono/zod-openapi';
import { errors, json, makeOpenApiApp } from '../openapi';
import { appTlsCheckStatus, customDomainTlsCheckStatus, type AppExistsCheck, type CustomDomainCheck } from '../apps/edge';
import { resolvePreviewHost } from '../sandbox-proxy/preview-hosts';
import { listLiveSandboxHostLabels } from '../sandbox-proxy/backend';
import { listOpenedPreviewPorts } from '../sandbox-proxy/preview-ports-in-use';
import { approvePreviewCertificateName } from './certificate-names';
import { createSnapshotSet } from '../shared/snapshot-set';

// The gate is anonymous, and every TLS handshake on a name Caddy has no
// certificate for asks it: a flood of made-up names arrives here. Caddy's ask
// carries no client address, so a per-client rate limit would be one budget
// for the whole deployment, and a flood would use it up and refuse real
// certificates. So the gate keeps no budget: each family answers from a
// snapshot reloaded at most every 2 s (shared/snapshot-set.ts). A flood costs
// at most 3 queries per 2 s per process, whatever its rate.

/** Whether a sandbox with this host label exists. */
export type SandboxExistsCheck = (sandboxLabel: string) => Promise<boolean>;

// replica-local: the host labels of live sandboxes, at most 2 s old.
const liveSandboxLabels = createSnapshotSet(listLiveSandboxHostLabels);
const defaultSandboxExists: SandboxExistsCheck = (sandboxLabel) => liveSandboxLabels(sandboxLabel.toLowerCase());

/** Whether someone opened this sandbox's preview port (sandbox-proxy/preview-ports-in-use.ts). */
export type PreviewPortCheck = (sandboxLabel: string, port: number) => Promise<boolean>;

/**
 * A preview host names a port, and any of 65,535 ports reaches a live sandbox.
 * Every certificate spends the deployment's shared ACME quota, so only a port
 * someone opened gets one: a member's open (`POST /v1/p/ticket` runs before the
 * browser reaches the host) or a public share link that resolved. The list is
 * shared by every API replica and read at most every 2 s, so an anonymous ask
 * records nothing and a flood of made-up ports costs no query each.
 */
const openedPreviewPorts = createSnapshotSet(listOpenedPreviewPorts);
const defaultPreviewPorts: PreviewPortCheck = (sandboxLabel, port) => openedPreviewPorts(`${sandboxLabel.toLowerCase()}:${port}`);

/**
 * The status for a preview hostname:
 *   200 — a real preview host for a sandbox that exists.
 *   403 — not a preview host shape (wrong domain, env prefix, or label form).
 *   404 — the right shape, but no such sandbox.
 *
 * A stopped sandbox counts, so its certificate is issued too — opening the
 * preview is expected to wake it, not to fail TLS. An archived or failed one
 * does not: it serves nothing. A port nobody opened: 404. A new name past
 * the deployment's weekly budget: 404.
 */
export async function previewTlsCheckStatus(
  domain: string | null | undefined,
  sandboxExists: SandboxExistsCheck = defaultSandboxExists,
  previewPorts: PreviewPortCheck = defaultPreviewPorts,
  previewName: PreviewNameCheck = approvePreviewCertificateName,
): Promise<200 | 403 | 404> {
  if (!domain) return 403;
  const matched = resolvePreviewHost(domain);
  if (!matched) return 403;
  // `*.localhost` previews never use ACME; accept without a database round-trip.
  if (matched.local) return 200;
  // Only the spelling Kortix builds: `p03000` reaches port 3000 too, but it is
  // another name to the CA, and it would not count against the budget below.
  // A `:port` suffix or a trailing dot never reaches the CA; it counts as the
  // host it names.
  if (domain.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '') !== matched.hostname) return 404;
  if (!(await sandboxExists(matched.sandboxLabel))) return 404;
  if (!(await previewPorts(matched.sandboxLabel.toLowerCase(), matched.port))) return 404;
  // An opened port: a name new to the deployment spends its weekly budget (certificate-names.ts).
  return (await previewName(matched.hostname)) ? 200 : 404;
}

/** Whether this preview host name may get a certificate: certificate-names.ts. */
export type PreviewNameCheck = (hostname: string) => Promise<boolean>;

type EdgeDeps = {
  appExists?: AppExistsCheck;
  sandboxExists?: SandboxExistsCheck;
  previewPorts?: PreviewPortCheck;
  previewName?: PreviewNameCheck;
  customDomain?: CustomDomainCheck;
};

/**
 * 200 if `domain` is a hostname this deployment actually serves — an App, a
 * sandbox preview, or a custom domain connected to an App. No two can match:
 * previews sit under a different base domain, and a custom domain is never
 * under one of this deployment's own.
 */
export async function edgeTlsCheckStatus(
  domain: string | null | undefined,
  deps: EdgeDeps = {},
): Promise<200 | 403 | 404> {
  const app = await appTlsCheckStatus(domain, deps.appExists);
  if (app !== 403) return app;
  const preview = await previewTlsCheckStatus(domain, deps.sandboxExists, deps.previewPorts, deps.previewName);
  if (preview !== 403) return preview;
  return customDomainTlsCheckStatus(domain, deps.customDomain);
}

/** Build the edge app; the existence checks are injectable for tests. */
export function createEdgeApp(deps: EdgeDeps = {}) {
  const edgeApp = makeOpenApiApp();

  edgeApp.openapi(
    createRoute({
      method: 'get',
      path: '/tls-check',
      tags: ['apps'],
      summary: 'On-demand-TLS gate: 200 iff <domain> is a host this instance serves',
      request: { query: z.object({ domain: z.string().optional() }) },
      responses: {
        200: json(z.object({ ok: z.boolean() }), 'Domain is a servable host'),
        ...errors(403, 404),
      },
    }),
    async (c) => {
      const status = await edgeTlsCheckStatus(c.req.query('domain'), deps);
      if (status === 200) return c.json({ ok: true }, 200);
      return c.json(
        {
          error: true,
          message: status === 404 ? 'No such host' : 'Not a servable host',
          status,
        },
        status,
      );
    },
  );

  return edgeApp;
}

export const edgeApp = createEdgeApp();
