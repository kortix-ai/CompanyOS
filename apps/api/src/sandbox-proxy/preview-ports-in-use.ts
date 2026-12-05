/**
 * The preview ports people opened, in `kortix.preview_port_opens`. The
 * on-demand TLS gate (edge/tls-check.ts) issues and renews a certificate only
 * for these. A port is noted when:
 *   - a preview session is established on it (preview-origin.ts): a member's
 *     navigation ticket (`POST /v1/p/ticket`, before the browser reaches the
 *     host), a member's token or cookie, or a public share on the host;
 *   - a public share link to it resolves (`GET /v1/p/public-share/:token`).
 * Each needs a credential or a share token, so an anonymous ask adds nothing.
 *
 * In PostgreSQL, because a self-host with a domain runs two API replicas: the
 * replica that notes a port is often not the one Caddy asks.
 *
 * Every certificate spends the deployment's shared ACME quota. The gate caps
 * new preview names for the whole deployment (edge/certificate-names.ts: 25
 * in 7 days). So no one opener takes all of it, one sandbox, and one opener
 * (`user:<id>` for a member, `account:<id>` for a share), add at most 8 new
 * ports in 7 days. Reopening a port in use adds nothing. A self-host with many
 * previews moves them to a wildcard certificate (`kortix self-host tls
 * wildcard`), which never asks the gate.
 */
import { previewPortOpens } from '@kortix/db';
import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { db } from '../shared/db';

/** How long an opened port counts as in use: longer than a certificate's renewal window. */
const IN_USE_MS = 90 * 24 * 60 * 60 * 1000;
/** New ports one sandbox, and one opener, may add in 7 days. */
export const NEW_PREVIEW_PORTS_PER_WEEK = 8;
const NEW_PORTS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** A port this process noted within a day is not written again. */
const REWRITE_AFTER_MS = 24 * 60 * 60 * 1000;
/** Ports this process remembers writing, at most; past it the oldest go first. */
const MAX_REMEMBERED = 50_000;

// replica-local: which ports this process wrote in the last day, to skip the write.
const writtenAt = new Map<string, number>();

const portKey = (sandboxLabel: string, port: number) => `${sandboxLabel.toLowerCase()}:${port}`;

function remember(key: string, now: number): void {
  writtenAt.delete(key);
  writtenAt.set(key, now);
  // A Map iterates in insertion order: the first entries are the oldest.
  while (writtenAt.size > MAX_REMEMBERED) writtenAt.delete(writtenAt.keys().next().value!);
}

/**
 * Someone opened this sandbox's port. Returns false, and notes nothing, when
 * the port is new and the sandbox or the opener already added 8 ports in 7 days.
 */
export async function notePreviewPortInUse(sandboxLabel: string, port: number, opener: string, now = new Date()): Promise<boolean> {
  const label = sandboxLabel.toLowerCase();
  const key = portKey(label, port);
  const written = writtenAt.get(key);
  if (written !== undefined && now.getTime() - written >= 0 && now.getTime() - written < REWRITE_AFTER_MS) return true;
  const noted = await db.transaction(async (tx) => {
    // The lock the weekly name budget takes: opens sent at once wait for each
    // other, so they cannot all read the same counts.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('edge-certificate-names', 0))`);
    const inUseSince = new Date(now.getTime() - IN_USE_MS);
    const [open] = await tx.select({ lastOpenedAt: previewPortOpens.lastOpenedAt }).from(previewPortOpens)
      .where(and(eq(previewPortOpens.sandboxLabel, label), eq(previewPortOpens.port, port)));
    if (open && open.lastOpenedAt > inUseSince) {
      await tx.update(previewPortOpens).set({ lastOpenedAt: now })
        .where(and(eq(previewPortOpens.sandboxLabel, label), eq(previewPortOpens.port, port)));
      return true;
    }
    const since = new Date(now.getTime() - NEW_PORTS_WINDOW_MS);
    const [counts] = await tx.select({
      sandbox: sql<number>`count(*) filter (where ${previewPortOpens.sandboxLabel} = ${label} and ${previewPortOpens.port} <> ${port})::int`,
      opener: sql<number>`count(*) filter (where ${previewPortOpens.opener} = ${opener})::int`,
    }).from(previewPortOpens).where(gt(previewPortOpens.firstOpenedAt, since));
    if ((counts?.sandbox ?? 0) >= NEW_PREVIEW_PORTS_PER_WEEK || (counts?.opener ?? 0) >= NEW_PREVIEW_PORTS_PER_WEEK) return false;
    await tx.insert(previewPortOpens)
      .values({ sandboxLabel: label, port, opener, firstOpenedAt: now, lastOpenedAt: now })
      .onConflictDoUpdate({
        target: [previewPortOpens.sandboxLabel, previewPortOpens.port],
        set: { opener, firstOpenedAt: now, lastOpenedAt: now },
      });
    // Ports nobody opened in 90 days: nothing renews them any more.
    await tx.delete(previewPortOpens).where(lt(previewPortOpens.lastOpenedAt, inUseSince));
    return true;
  });
  if (noted) remember(key, now.getTime());
  return noted;
}

/** `label:port` of every port someone opened in the last 90 days: what the TLS gate admits. */
export async function listOpenedPreviewPorts(now = new Date()): Promise<string[]> {
  const rows = await db.select({ sandboxLabel: previewPortOpens.sandboxLabel, port: previewPortOpens.port })
    .from(previewPortOpens)
    .where(gt(previewPortOpens.lastOpenedAt, new Date(now.getTime() - IN_USE_MS)));
  return rows.map((row) => portKey(row.sandboxLabel, row.port));
}
