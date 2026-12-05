/**
 * What a Browser account's browsers cost, through the paths every sandbox uses.
 *
 * Box time: a Platinum browser is a sandbox of a fixed size (2 vCPU, 2 GB, 10 GB
 * disk; Platinum browsers.md "Limits"). Each browser Kortix opens is one
 * `browser_account_runs` row and one compute window of workload `browser`
 * (`sandbox_id` = `run_id`): billing/services/compute-metering.ts opens it,
 * settles it every 5 minutes at the platform's compute list price, and closes
 * it, exactly as for a session's sandbox. The window carries the agent's
 * session, so the browser's time shows in that session's costs.
 *
 * Residential proxy: Platinum bills the managed exit per byte under the
 * browser's sandbox id, in the same billing feed as every sandbox's
 * (billing/services/residential-proxy-charges.ts). {@link browserRunForSandbox}
 * finds the workspace for it.
 *
 * Shown on the account: the run durations, and the proxy bytes Platinum
 * reported for each browser just before Kortix deleted it.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { browserAccountRuns } from '@kortix/db';
import { endComputeSession, markComputeSessionAlive, pauseComputeSession, startComputeSession } from '../../../billing/services/compute-metering';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';

type RunRow = typeof browserAccountRuns.$inferSelect;

/** The reserved size of one Platinum browser. */
export const BROWSER_SPEC = { cpuCores: 2, memoryGb: 2, diskGb: 10, gpuCount: 0 } as const;

/**
 * Open the compute window of a browser that just started, or that runs again
 * after an idle pause (Platinum resumes a paused browser when a client
 * connects). Idempotent: an open window is reused. Never throws: a missed open
 * under-bills, it never blocks the browser.
 */
export async function meterBrowserOpened(run: RunRow, connectionId: string): Promise<void> {
  try {
    await startComputeSession({
      sandboxId: run.runId,
      accountId: run.accountId,
      sessionId: run.sessionId,
      actorUserId: run.userId,
      provider: 'platinum',
      spec: BROWSER_SPEC,
      workloadType: 'browser',
      metadata: {
        browser_account_id: run.browserAccountId,
        connection_id: connectionId,
        platinum_browser_id: run.platinumBrowserId,
        purpose: run.purpose,
      },
    });
  } catch (error) {
    logger.warn('[browser-connector] compute window not opened', { runId: run.runId, error: String(error) });
  }
}

/** Platinum answered that the browser runs: evidence for the billing clamp (compute-liveness.ts). */
export async function meterBrowserAlive(runId: string): Promise<void> {
  await markComputeSessionAlive(runId).catch((error) =>
    logger.warn('[browser-connector] liveness stamp failed', { runId, error: String(error) }),
  );
}

/**
 * An idle timeout paused the browser: Platinum bills only its disk now, so the
 * compute window stops (the run stays open; the next start reopens a window).
 */
export async function meterBrowserPaused(runId: string): Promise<void> {
  await pauseComputeSession(runId).catch((error) =>
    logger.warn('[browser-connector] compute window not paused; the next tick retries', { runId, error: String(error) }),
  );
}

/** Close the browser's compute window. The invariant sweep closes it too, from the closed run. */
export async function meterBrowserClosed(runId: string): Promise<void> {
  await endComputeSession(runId).catch((error) =>
    logger.warn('[browser-connector] compute window not closed; the invariant sweep closes it', { runId, error: String(error) }),
  );
}

/**
 * The workspace, and the session label, behind a Platinum sandbox that is a Browser account's browser.
 * `browser_account_runs.platinum_sandbox_id` is Kortix's own sandbox→browser index.
 * TODO(platinum ask: `browser_id` and `metadata` on billing events): read the account from the event.
 */
export async function browserRunForSandbox(platinumSandboxId: string): Promise<{ accountId: string; sessionId: string } | null> {
  const [run] = await db
    .select({ accountId: browserAccountRuns.accountId, sessionId: browserAccountRuns.sessionId, browserAccountId: browserAccountRuns.browserAccountId })
    .from(browserAccountRuns)
    .where(eq(browserAccountRuns.platinumSandboxId, platinumSandboxId))
    .limit(1);
  if (!run) return null;
  return { accountId: run.accountId, sessionId: run.sessionId ?? `browser-account:${run.browserAccountId}` };
}

export interface BrowserAccountUsage {
  /** Seconds browsers ran on this account, open ones up to now. */
  seconds: number;
  /** Residential proxy bytes, as Platinum reported them at each close. */
  proxy_bytes: number;
}

/** Usage per account, for the accounts' rows. */
export async function usageForAccounts(browserAccountIds: readonly string[]): Promise<Map<string, BrowserAccountUsage>> {
  const out = new Map<string, BrowserAccountUsage>();
  if (browserAccountIds.length === 0) return out;
  const rows = await db
    .select({
      id: browserAccountRuns.browserAccountId,
      seconds: sql<string>`coalesce(sum(extract(epoch from (coalesce(${browserAccountRuns.closedAt}, now()) - ${browserAccountRuns.openedAt}))), 0)`,
      proxyBytes: sql<string>`coalesce(sum(${browserAccountRuns.proxyBytes}), 0)`,
    })
    .from(browserAccountRuns)
    .where(and(inArray(browserAccountRuns.browserAccountId, [...browserAccountIds])))
    .groupBy(browserAccountRuns.browserAccountId);
  for (const row of rows) out.set(row.id, { seconds: Math.max(0, Math.round(Number(row.seconds))), proxy_bytes: Number(row.proxyBytes) });
  return out;
}
