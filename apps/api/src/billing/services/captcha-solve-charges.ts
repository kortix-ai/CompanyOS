/**
 * CAPTCHA solve billing: a Platinum browser Kortix opens can solve CAPTCHAs.
 * Platinum bills each successful solve once, as a `browser.captcha_solve`
 * event in its billing feed under the browser's sandbox id. A failed solve, or
 * a challenge that passed by waiting, has no event and costs nothing. This
 * meter debits each event from the wallet of the workspace that opened the
 * browser, at 1× like residential proxy bytes, once per event (key
 * `platinum-captcha:<event id>`), through the shared feed loop
 * (platinum-charge-feed.ts). A new debit, never a replay, adds the solve to the
 * browser's run, which the Browser account's usage line sums.
 *
 * Not charged: a sandbox that is not one of this deployment's browsers, a
 * workspace with no credit account (browserRunForSandbox), and every
 * deployment with charging off: its worker does not start
 * (worker/jobs/residential-proxy-billing.ts).
 */
import { logger } from '../../lib/logger';
import type { SettleInput, SettleResult } from '../wallet';
import { settleAndCheckAutoTopup } from './wallet-debits';
import { addChargedCaptchaSolves, browserRunForSandbox } from '../../connectors/kortix-agent/browser/usage';
import { platinumChargeFeedDeps, syncPlatinumCharges, type PlatinumChargeFeedDeps } from './platinum-charge-feed';

export const CAPTCHA_SOLVE_EVENT_TYPE = 'browser.captcha_solve';
export const CAPTCHA_SOLVE_CURSOR_KEY = 'platinum.captcha_solve.cursor';

export interface CaptchaSolveChargeDeps extends PlatinumChargeFeedDeps {
  /** The browser run behind a Platinum sandbox id, or null when it is not one of ours or is not charged. */
  run(platinumSandboxId: string): Promise<{ runId: string; accountId: string; sessionId: string; browserAccountId: string | null } | null>;
  settle(input: SettleInput): Promise<Pick<SettleResult, 'replayed'>>;
  /** Add newly charged solves, and their cost in micro-USD, to the run. */
  counted(runId: string, solves: number, micros: number): Promise<void>;
}

/** The real collaborators: Platinum over HTTP, the database, the wallet. */
export const captchaSolveChargeDeps: CaptchaSolveChargeDeps = {
  ...platinumChargeFeedDeps,
  run: browserRunForSandbox,
  settle: settleAndCheckAutoTopup,
  counted: addChargedCaptchaSolves,
};

/** Debit every CAPTCHA solve Platinum published since the last tick. */
export function syncCaptchaSolveCharges(
  deps: CaptchaSolveChargeDeps = captchaSolveChargeDeps,
): Promise<{ debited: number; skipped: number }> {
  return syncPlatinumCharges(
    {
      tag: '[captcha-solve]',
      eventType: CAPTCHA_SOLVE_EVENT_TYPE,
      cursorKey: CAPTCHA_SOLVE_CURSOR_KEY,
      async charge(event, amount) {
        const run = await deps.run(event.sandbox_id);
        if (!run) {
          logger.info('[captcha-solve] solve for a browser this deployment does not charge; skipped', {
            eventId: event.id,
            platinumSandboxId: event.sandbox_id,
          });
          return 'skipped';
        }
        if (amount === 0) return 'skipped';
        const solves = Math.max(1, Math.round(Number(event.quantity) || 1));
        const type = event.size_class || 'captcha';
        const result = await deps.settle({
          accountId: run.accountId,
          amount,
          description: `Captcha solve · ${run.sessionId} · ${type}`,
          kind: 'captcha_debit',
          key: { request: `platinum-captcha:${event.id}` },
          audit: {
            session_id: run.sessionId,
            run_id: run.runId,
            browser_account_id: run.browserAccountId,
            platinum_sandbox_id: event.sandbox_id,
            platinum_event_id: event.id,
            captcha_type: type,
            solves,
          },
        });
        // The run's count is display only: a failed write never holds the feed back.
        if (!result.replayed) {
          await deps.counted(run.runId, solves, Math.round(Number(event.amount_micros))).catch((error) =>
            logger.warn('[captcha-solve] solve charged but not added to its run', { eventId: event.id, error: String(error) }),
          );
        }
        return 'debited';
      },
    },
    deps,
  );
}
