/**
 * The deployment-wide budget for new preview certificate names on a self-host.
 *
 * The CA's quota is per registered domain: Let's Encrypt issues at most 50 new
 * certificates a week for one, and App hosts and preview hosts share it. So
 * the on-demand TLS gate (tls-check.ts) approves at most 25 new preview names
 * in 7 days, and leaves the other half for App hosts. A name approved once is
 * stored and passes again without spending the budget: the CA does not count
 * a renewal of the same name either. A self-host with many previews moves
 * them to a wildcard certificate (`kortix self-host tls wildcard`), which
 * never asks the gate.
 *
 * Only the gate calls this, and only for a port someone opened
 * (sandbox-proxy/preview-ports-in-use.ts): an anonymous ask never reaches the
 * database.
 */
import { edgeCertificateNames } from '@kortix/db';
import { eq, gt, sql } from 'drizzle-orm';
import { db } from '../shared/db';

/** New preview names approved in 7 days: half of the CA's 50 per registered domain. */
export const NEW_PREVIEW_NAMES_PER_WEEK = 25;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Whether this preview host name may get a certificate now. Stores a new name it approves. */
export async function approvePreviewCertificateName(hostname: string, now = new Date()): Promise<boolean> {
  const name = hostname.toLowerCase();
  return db.transaction(async (tx) => {
    // Asks for new names wait for each other, so asks sent at once cannot all read the same count.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('edge-certificate-names', 0))`);
    const [known] = await tx.select({ hostname: edgeCertificateNames.hostname })
      .from(edgeCertificateNames).where(eq(edgeCertificateNames.hostname, name)).limit(1);
    if (known) return true;
    const [recent] = await tx.select({ count: sql<number>`count(*)::int` })
      .from(edgeCertificateNames).where(gt(edgeCertificateNames.approvedAt, new Date(now.getTime() - WEEK_MS)));
    if ((recent?.count ?? 0) >= NEW_PREVIEW_NAMES_PER_WEEK) return false;
    await tx.insert(edgeCertificateNames).values({ hostname: name, approvedAt: now }).onConflictDoNothing();
    return true;
  });
}
