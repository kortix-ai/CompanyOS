/**
 * The preview ports people opened. The on-demand TLS gate (edge/tls-check.ts)
 * issues and renews a certificate only for these. A port is noted when:
 *   - a preview session is established on it (preview-origin.ts): a member's
 *     navigation ticket (`POST /v1/p/ticket`, before the browser reaches the
 *     host), a member's token or cookie, or a public share on the host;
 *   - a public share link to it resolves (`GET /v1/p/public-share/:token`).
 * Each needs a credential or a share token, so an anonymous ask adds nothing.
 *
 * Every certificate spends the deployment's shared ACME quota. The gate caps
 * new preview names for the whole deployment (edge/certificate-names.ts: 25
 * in 7 days). So no one opener takes all of it, one sandbox, and one opener
 * (the member, or the account of a share), add at most 8 new ports in 7 days.
 * Reopening a port in use adds nothing. A self-host with many previews moves
 * them to a wildcard certificate (`kortix self-host tls wildcard`), which
 * never asks this gate.
 *
 * Kept in memory: a self-host runs one API process. After a restart a port is
 * noted again at its next open, before its certificate is due for renewal.
 */

/** How long an opened port counts as in use: longer than a certificate's renewal window. */
const IN_USE_MS = 90 * 24 * 60 * 60 * 1000;
/** New ports one sandbox, and one opener, may add in 7 days. */
export const NEW_PREVIEW_PORTS_PER_WEEK = 8;
const NEW_PORTS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Entries kept at most in each map; past it the oldest go first. */
const MAX_ENTRIES = 50_000;

// replica-local: a self-host runs one API process, the only one Caddy asks.
const openedAt = new Map<string, number>();
// replica-local: when each sandbox and each opener added a new port, last 7 days.
const added = new Map<string, number[]>();

const portKey = (sandboxLabel: string, port: number) => `${sandboxLabel.toLowerCase()}:${port}`;

/** Insert as newest, then drop the oldest entries past the bound (a Map iterates in insertion order). */
function setNewest<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!);
}

function addedRecently(key: string, now: number): number[] {
  return (added.get(key) ?? []).filter((at) => now - at < NEW_PORTS_WINDOW_MS);
}

/**
 * Someone opened this sandbox's port. `opener` is `user:<id>` for a member or
 * `account:<id>` for a public share. Returns false, and notes nothing, when the
 * port is new and the sandbox or the opener already added 8 ports in 7 days.
 */
export function notePreviewPortInUse(sandboxLabel: string, port: number, opener: string, now = Date.now()): boolean {
  const entry = portKey(sandboxLabel, port);
  const last = openedAt.get(entry);
  if (last === undefined || now - last >= IN_USE_MS) {
    const sandbox = `sandbox:${sandboxLabel.toLowerCase()}`;
    const bySandbox = addedRecently(sandbox, now);
    const byOpener = addedRecently(opener, now);
    if (bySandbox.length >= NEW_PREVIEW_PORTS_PER_WEEK || byOpener.length >= NEW_PREVIEW_PORTS_PER_WEEK) return false;
    setNewest(added, sandbox, [...bySandbox, now]);
    setNewest(added, opener, [...byOpener, now]);
  }
  setNewest(openedAt, entry, now);
  return true;
}

/** Whether someone opened this sandbox's port in the last 90 days. */
export function previewPortInUse(sandboxLabel: string, port: number, now = Date.now()): boolean {
  const at = openedAt.get(portKey(sandboxLabel, port));
  return at !== undefined && now - at < IN_USE_MS;
}
