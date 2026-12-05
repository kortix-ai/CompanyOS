/**
 * The self-host Apps edge: the small, UNAUTHENTICATED surface the operator's
 * own reverse proxy (Caddy) calls before it serves App traffic.
 *
 * Today it is one route — the on-demand-TLS gate. On a self-host box every App
 * publishes on `<env>-<slug>-<route-key>.{$KORTIX_APPS_BASE_DOMAIN}`. A second-
 * level wildcard certificate is impractical, so Caddy issues a certificate
 * PER-APP on the first request via ACME HTTP-01 (`on_demand`). Caddy requires a
 * global `on_demand_tls { ask <url> }` to bound that issuance: before minting a
 * certificate for a hostname it GETs `<url>?domain=<host>` and issues only on a
 * 2xx. This route is that `ask` endpoint — it returns 200 only for a real,
 * resolvable App public host, so a random hostname pointed at the box cannot
 * mint unbounded certificates.
 */
import { normalizeCustomHostname } from './domain-hostname';
import { customDomainServes } from './domain-lookup';
import { resolveAppHost } from './hostnames';
import { listServedRouteKeys } from './public-proxy';
import { createSnapshotSet } from '../shared/snapshot-set';

/** Whether an App with this immutable route key exists and is servable. */
export type AppExistsCheck = (routeKey: string) => Promise<boolean>;

/** Whether `hostname` is a custom domain whose ownership was proven, on a live App. */
export type CustomDomainCheck = (hostname: string) => Promise<boolean>;

const defaultCustomDomain: CustomDomainCheck = customDomainServes;

/**
 * Whether an App with this route key is served: not deleted, in an active
 * workspace. A deployed-but-cold App counts, so its certificate is minted for
 * the cold-start page too. Read from a snapshot (shared/snapshot-set.ts), so a
 * flood of made-up App hosts costs one query per 2 s.
 */
// replica-local: the route keys of served Apps, at most 2 s old.
const defaultAppExists: AppExistsCheck = createSnapshotSet(listServedRouteKeys);

/**
 * The HTTP status the on-demand-TLS `ask` answers with for `domain`:
 *   200 — a real App host; Caddy may issue a certificate.
 *   403 — not an App host shape (wrong domain, env prefix, or label form).
 *   404 — an App host shape, but no such App exists.
 * A custom domain is checked by customDomainTlsCheckStatus.
 * Split out from the route so it is testable without a running server or DB
 * (inject `appExists`).
 */
export async function appTlsCheckStatus(
  domain: string | null | undefined,
  appExists: AppExistsCheck = defaultAppExists,
): Promise<200 | 403 | 404> {
  if (!domain) return 403;
  const matched = resolveAppHost(domain);
  if (!matched) return 403;
  // Local `*.apps.localhost` hosts never use on-demand TLS; accept without a DB
  // round-trip so a dev box is never gated on it.
  if (matched.local) return 200;
  return (await appExists(matched.routeKey)) ? 200 : 404;
}

// The Hono app that used to live here is gone: one handler now answers for both
// wildcard families and is mounted from edge/tls-check.ts at BOTH
// /v1/apps/edge/tls-check and /v1/edge/tls-check. This file keeps the App-side
// status rule that handler composes.

/**
 * The status for a custom domain an App's owner connected (apps/domains.ts):
 *   200 — its ownership is proven (TXT record) and its App is live.
 *   403 — anything else: not a public domain name, one of this deployment's
 *         own, or a domain no App holds with proven ownership. A domain whose
 *         DNS still points here after its owner left (a dangling record)
 *         never gets a certificate.
 */
export async function customDomainTlsCheckStatus(
  domain: string | null | undefined,
  customDomain: CustomDomainCheck = defaultCustomDomain,
): Promise<200 | 403> {
  if (!domain) return 403;
  const checked = normalizeCustomHostname(domain);
  if (!checked.ok || checked.hostname !== domain.toLowerCase()) return 403;
  return (await customDomain(checked.hostname)) ? 200 : 403;
}
