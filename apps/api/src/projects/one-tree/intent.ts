/**
 * A switch to one tree that has not finished (`kortix.one_tree_switches`):
 * written before the switch writes anything to storage, so a process that
 * stops leaves behind what it was doing. `switching` is undone (undo.ts) and
 * `settling`, set in the transaction that stores the flag, is finished
 * (settle.ts), by the process itself, a later switch, or the job
 * `one-tree-switch` (recover.ts).
 *
 * The holder renews a lease while it works. Nobody else touches the row, or
 * the files it names, until the lease ran out; a holder that lost it stops.
 * While the row says `switching`, GitHub sync and the git export leave the
 * workspace alone ({@link unfinishedSwitch}): the flag is still off, and the
 * files of the switch may be on the config volume.
 */
import { oneTreeSwitches, type OneTreeSwitchFiles } from '@kortix/db';
import { and, asc, eq, exists, lte, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { OneTreeRefusedError } from './errors';

/** How long a stopped process holds its switch. */
export const SWITCH_LEASE_MS = 3 * 60_000;
const RENEW_MS = SWITCH_LEASE_MS / 4;
const RETRY_MS = 60_000;
const RETRY_CAP_MS = 60 * 60_000;

export interface Switch {
  projectId: string;
  leaseId: string;
  phase: 'switching' | 'settling';
  /** The config volume head the switch lands on. */
  base: string;
  files: OneTreeSwitchFiles;
  attempts: number;
}

/** Another process took the switch over: this one stops where it is. */
export class SwitchLostError extends Error {
  constructor() {
    super('Another process took this switch to one tree over');
    this.name = 'SwitchLostError';
  }
}

const t = oneTreeSwitches;
const until = (ms: number) => sql`now() + make_interval(secs => ${ms / 1000})`;
const held = (s: Switch) => and(eq(t.projectId, s.projectId), eq(t.leaseId, s.leaseId));
const switchOf = (row: typeof t.$inferSelect): Switch => ({ projectId: row.projectId, leaseId: row.leaseId, phase: row.phase as Switch['phase'], base: row.baseVersionId, files: row.files, attempts: row.attempts });

const running = () => new OneTreeRefusedError('one_tree_running', 'A switch of this workspace to one tree is running, or stopped a moment ago. Try again in a few minutes. Nothing was changed.');

/** Condition: a switch of the project in `projectId` has not stored its flag. */
export const unfinishedSwitch = (projectId: AnyPgColumn) => exists(db.select({ one: sql`1` }).from(t).where(and(eq(t.projectId, projectId), eq(t.phase, 'switching'))));

/** Start a switch on config version `base`. Refuses while another one is on record. */
export async function beginSwitch(projectId: string, base: string): Promise<Switch> {
  const [row] = await db
    .insert(t)
    .values({ projectId, baseVersionId: base, files: { seen: {}, added: {}, memory: {} }, leaseId: crypto.randomUUID(), leaseUntil: until(SWITCH_LEASE_MS) })
    .onConflictDoNothing({ target: t.projectId })
    .returning();
  if (!row) throw running();
  return switchOf(row);
}

/** Take over the switch of `projectId` that stopped; null when none is on record. Refuses while its lease is live. */
export async function takeOverSwitch(projectId: string): Promise<Switch | null> {
  const claimed = await claim(projectId);
  if (claimed) return claimed;
  const [row] = await db.select({ projectId: t.projectId }).from(t).where(eq(t.projectId, projectId)).limit(1);
  if (row) throw running();
  return null;
}

/** The switches whose process stopped, the longest first, each claimed when it is reached. */
export async function* stoppedSwitches(limit: number): AsyncGenerator<Switch> {
  const due = await db.select({ projectId: t.projectId }).from(t).where(lte(t.leaseUntil, sql`now()`)).orderBy(asc(t.leaseUntil)).limit(limit);
  for (const { projectId } of due) {
    const claimed = await claim(projectId);
    if (claimed) yield claimed;
  }
}

async function claim(projectId: string): Promise<Switch | null> {
  const [row] = await db
    .update(t)
    .set({ leaseId: crypto.randomUUID(), leaseUntil: until(SWITCH_LEASE_MS) })
    .where(and(eq(t.projectId, projectId), lte(t.leaseUntil, sql`now()`)))
    .returning();
  return row ? switchOf(row) : null;
}

/** Keep the lease; `files` stores what the switch read and wrote since. Throws {@link SwitchLostError}. */
export async function renewSwitch(s: Switch, files?: OneTreeSwitchFiles): Promise<void> {
  const [row] = await db.update(t).set({ leaseUntil: until(SWITCH_LEASE_MS), ...(files ? { files } : {}) }).where(held(s)).returning({ projectId: t.projectId });
  if (!row) throw new SwitchLostError();
}

/** Inside the transaction that stores the flag: from here on the switch is finished, never undone. Holds the row until the commit. */
export async function settlingSwitch(s: Switch): Promise<void> {
  const [row] = await db.update(t).set({ phase: 'settling', leaseUntil: until(SWITCH_LEASE_MS) }).where(held(s)).returning({ projectId: t.projectId });
  if (!row) throw new SwitchLostError();
}

/** Renew the lease on a timer until the answer is called. */
export function keepSwitch(s: Switch): () => void {
  const timer = setInterval(() => {
    renewSwitch(s).catch((err) => logger.warn(`[one-tree] project ${s.projectId}: renewing the switch failed; the next renewal retries`, { error: err instanceof Error ? err.name : typeof err }));
  }, RENEW_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Give the switch back after a failure: the job goes on from it, later each time. */
export async function releaseSwitch(s: Switch): Promise<void> {
  const wait = Math.min(RETRY_MS * 2 ** s.attempts, RETRY_CAP_MS);
  await db.update(t).set({ leaseUntil: until(wait), attempts: s.attempts + 1 }).where(held(s));
}

/** The switch is done, or undone. */
export async function endSwitch(s: Switch): Promise<void> {
  await db.delete(t).where(held(s));
}
