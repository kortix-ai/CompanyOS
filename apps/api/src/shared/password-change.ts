/**
 * "Was this credential issued before the person's last password change?"
 *
 * A password change, reset or recovery ends every other session (CASA ASVS
 * 2.2.2). GoTrue deletes the other Supabase sessions; the `auth.users` trigger
 * `revoke_login_credentials_on_password_change` (packages/db/migrations)
 * revokes every Kortix credential that has a row, in the same transaction, and
 * records the time in `kortix.password_changes`.
 *
 * This module serves the credentials that have no row: a stateless cookie or
 * an open socket that carries the time it was issued. One issued before the
 * change is refused: the sandbox preview cookie (`sandbox-proxy/preview-origin.ts`),
 * the App access cookie (`apps/public-proxy-access.ts`) and the Chrome
 * extension socket (`chrome/ws.ts`).
 *
 * Each replica keeps the answer per person for `CACHE_MS`, so a change
 * reaches every replica within that window. A failed read throws and is not
 * kept: the caller decides.
 */
import { eq } from 'drizzle-orm';
import { passwordChanges } from '@kortix/db';
import { db } from './db';
import { isUuid } from './validate';

const CACHE_MS = 30_000;
const CACHE_MAX = 10_000;

// replica-local: a read-through copy of one row per person. An entry lives at
// most CACHE_MS, which bounds how long a password change takes to void this
// replica's stateless credentials.
const cache = new Map<string, { changedAtSeconds: number | null; readAtMs: number }>();

type Loader = (userId: string) => Promise<Date | null>;

async function readChangedAt(userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ changedAt: passwordChanges.changedAt })
    .from(passwordChanges)
    .where(eq(passwordChanges.userId, userId))
    .limit(1);
  return row?.changedAt ?? null;
}

let loader: Loader = readChangedAt;

/** The person's last password change in epoch seconds, or null when none is recorded. Throws when the read fails. */
export async function passwordChangedAtSeconds(userId: string, nowMs = Date.now()): Promise<number | null> {
  if (!isUuid(userId)) return null;
  const hit = cache.get(userId);
  if (hit && nowMs - hit.readAtMs < CACHE_MS) return hit.changedAtSeconds;
  const changedAt = await loader(userId);
  const changedAtSeconds = changedAt ? Math.floor(changedAt.getTime() / 1000) : null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(userId, { changedAtSeconds, readAtMs: nowMs });
  return changedAtSeconds;
}

/**
 * True when a credential `userId` was issued at `issuedAtSeconds` predates
 * their last password change. Whole seconds: a credential issued in the
 * second of the change stays valid. Throws when the read fails.
 */
export async function issuedBeforePasswordChange(userId: string, issuedAtSeconds: number, nowMs = Date.now()): Promise<boolean> {
  const changedAt = await passwordChangedAtSeconds(userId, nowMs);
  return changedAt !== null && issuedAtSeconds < changedAt;
}

/** Test seam: replace the row read (null restores it) and clear the cache. */
export function __setPasswordChangeLoaderForTests(next: Loader | null): void {
  loader = next ?? readChangedAt;
  cache.clear();
}
