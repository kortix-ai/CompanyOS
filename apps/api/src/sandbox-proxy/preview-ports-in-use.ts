/**
 * The preview ports people opened. The on-demand TLS gate (edge/tls-check.ts)
 * issues and renews a certificate only for these. A port is noted when:
 *   - a preview session is established on it (preview-origin.ts): a member's
 *     navigation ticket (`POST /v1/p/ticket`, before the browser reaches the
 *     host), a member's token or cookie, or a public share on the host;
 *   - a public share link to it resolves (`GET /v1/p/public/:token`).
 * Each needs a credential or a share token, so an anonymous ask adds nothing.
 * Kept in memory: a self-host runs one API process. After a restart a port is
 * noted again at its next open, before its certificate is due for renewal.
 */

/** How long an opened port counts as in use: longer than a certificate's renewal window. */
const IN_USE_MS = 90 * 24 * 60 * 60 * 1000;
/** Ports kept at most; past it the oldest go first. */
const MAX_PORTS = 50_000;

// replica-local: a self-host runs one API process, the only one Caddy asks.
const openedAt = new Map<string, number>();

const key = (sandboxLabel: string, port: number) => `${sandboxLabel.toLowerCase()}:${port}`;

/** A preview session was established on this sandbox's port. */
export function notePreviewPortInUse(sandboxLabel: string, port: number, now = Date.now()): void {
  const entry = key(sandboxLabel, port);
  openedAt.delete(entry);
  openedAt.set(entry, now);
  // A Map iterates in insertion order: the first entries are the oldest.
  while (openedAt.size > MAX_PORTS) openedAt.delete(openedAt.keys().next().value!);
}

/** Whether someone opened this sandbox's port in the last 90 days. */
export function previewPortInUse(sandboxLabel: string, port: number, now = Date.now()): boolean {
  const at = openedAt.get(key(sandboxLabel, port));
  return at !== undefined && now - at < IN_USE_MS;
}
