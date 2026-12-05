/**
 * One browser per web account at a time: the lease. Pure decisions; the
 * conditional UPDATE in ./accounts.ts applies them atomically.
 *
 * Holders: `session:<id>` (an agent session), `user:<id>` (a person, or a
 * call with no session). A holder that calls again gets its own browser back
 * with a fresh CDP URL; anyone else waits until the lease ends.
 */

export type LeaseKind = 'connect' | 'agent';

export interface LeaseRow {
  leaseKind: LeaseKind | null;
  leaseHolder: string | null;
  leaseExpiresAt: Date | null;
  platinumBrowserId: string | null;
}

export type LeaseDecision =
  | { kind: 'free' }
  | { kind: 'mine'; browserId: string | null }
  | { kind: 'busy'; heldBy: LeaseKind; until: Date };

/** Agent leases: default 30 minutes, at most 4 hours. */
export const DEFAULT_AGENT_LEASE_MINUTES = 30;
export const MAX_AGENT_LEASE_MINUTES = 240;
/** A person signing in has 20 minutes. */
export const CONNECT_LEASE_MINUTES = 20;

export function holderFor(caller: { sessionId: string | null; userId: string | null }): string | null {
  if (caller.sessionId) return `session:${caller.sessionId}`;
  if (caller.userId) return `user:${caller.userId}`;
  return null;
}

export function decideLease(row: LeaseRow, holder: string, kind: LeaseKind, now: Date): LeaseDecision {
  const live = row.leaseHolder !== null && row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() > now.getTime();
  if (!live) return { kind: 'free' };
  if (row.leaseHolder === holder && row.leaseKind === kind) return { kind: 'mine', browserId: row.platinumBrowserId };
  return { kind: 'busy', heldBy: row.leaseKind ?? 'agent', until: row.leaseExpiresAt! };
}

/** The lease length an agent asked for, clamped to 5 minutes … 4 hours. */
export function agentLeaseMinutes(requested: unknown): number {
  const n = typeof requested === 'number' && Number.isFinite(requested) ? Math.round(requested) : DEFAULT_AGENT_LEASE_MINUTES;
  return Math.min(MAX_AGENT_LEASE_MINUTES, Math.max(5, n));
}
