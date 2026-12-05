/**
 * The Browser connector's worker tick (worker/jobs/browser-accounts.ts), leader only:
 *
 * 1. Ended leases: an agent that never called `close` (its session ended, it
 *    crashed) or a person who left the sign-in window. An agent's browser is
 *    saved into the profile first; a person's unfinished sign-in is not. Then
 *    the browser is deleted, and its run and compute window close.
 * 2. Open browsers: Platinum is asked about each. A running one gets a
 *    liveness stamp on its compute window (billing evidence,
 *    billing/services/compute-liveness.ts). One Platinum no longer runs
 *    (deleted at its hard stop, paused, failed) closes its run and window and
 *    frees the account.
 * 3. Removed accounts: the account row was deleted (a person, the workspace or
 *    the Kortix account went) or revoked. Its browser and Platinum profile are
 *    deleted, then its row. So nothing signed in outlives its account.
 *
 * Every step tolerates "already gone" and leaves the row for the next tick on
 * any other failure.
 */
import { eq } from 'drizzle-orm';
import { browserAccounts } from '@kortix/db';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { closeAccountBrowser, closeRun, destroyPlatinumSide, openBrowserRunId, sweepCandidates, updateBrowserAccountRow } from './accounts';
import { getBrowser, LIVE_BROWSER_STATUSES, saveProfile, browsersConfigured } from './platinum';
import { meterBrowserAlive } from './usage';

export interface BrowserAccountsSweepResult {
  leasesEnded: number;
  browsersAlive: number;
  browsersGone: number;
  accountsRemoved: number;
  errors: number;
}

export async function sweepBrowserAccounts(): Promise<BrowserAccountsSweepResult> {
  const result: BrowserAccountsSweepResult = { leasesEnded: 0, browsersAlive: 0, browsersGone: 0, accountsRemoved: 0, errors: 0 };
  if (!browsersConfigured()) return result;
  const { expired, open, orphaned } = await sweepCandidates();
  for (const row of expired) {
    try {
      let saved = false;
      if (row.leaseKind === 'agent' && row.platinumBrowserId && row.platinumProfileId) {
        saved = await saveProfile(row.platinumBrowserId, row.platinumProfileId).then(() => true).catch(() => false);
      }
      await closeAccountBrowser(row, 'lease_ended');
      if (saved) await updateBrowserAccountRow(row.browserAccountId, { lastSavedAt: new Date() });
      result.leasesEnded += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] ending a lease failed; the next tick retries', { browserAccountId: row.browserAccountId, error: String(error) });
    }
  }
  for (const row of open) {
    const browserId = row.platinumBrowserId;
    if (!browserId) continue;
    try {
      const browser = await getBrowser(browserId);
      if (browser && LIVE_BROWSER_STATUSES.has(browser.status)) {
        const runId = await openBrowserRunId(browserId);
        if (runId) await meterBrowserAlive(runId);
        result.browsersAlive += 1;
        continue;
      }
      // Gone: Platinum stopped it (its hard stop, a pause, a failure). Nothing to save.
      if (browser) await closeAccountBrowser(row, `browser_${browser.status}`);
      else {
        await closeRun(browserId, 'browser_gone', null);
        await updateBrowserAccountRow(row.browserAccountId, { platinumBrowserId: null, leaseKind: null, leaseHolder: null, leaseExpiresAt: null });
      }
      result.browsersGone += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] reading a browser failed; the next tick retries', { browserAccountId: row.browserAccountId, error: String(error) });
    }
  }
  for (const row of orphaned) {
    try {
      await destroyPlatinumSide(row, 'account_removed');
      await db.delete(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId));
      result.accountsRemoved += 1;
    } catch (error) {
      result.errors += 1;
      logger.warn('[browser-connector] removing a deleted account’s profile failed; the next tick retries', {
        browserAccountId: row.browserAccountId,
        error: String(error),
      });
    }
  }
  return result;
}
