/**
 * Residential proxy billing: Platinum meters the residential proxy traffic of
 * each box and publishes what it charged in its billing feed,
 * `GET /v1/billing/events?event_type=sandbox.residential_proxy`. This meter
 * debits each charge from the wallet of the account that owns the box, at 1×,
 * once per event (key `platinum-resi:<event id>`), through the shared feed
 * loop (platinum-charge-feed.ts).
 */
import { sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import type { SettleInput } from '../wallet';
import { settleAndCheckAutoTopup } from './wallet-debits';
import { browserRunForSandbox } from '../../connectors/kortix-agent/browser/usage';
import { platinumChargeFeedDeps, syncPlatinumCharges, type PlatinumChargeFeedDeps } from './platinum-charge-feed';

export const RESIDENTIAL_PROXY_EVENT_TYPE = 'sandbox.residential_proxy';
export const RESIDENTIAL_PROXY_CURSOR_KEY = 'platinum.residential_proxy.cursor';

export interface ResidentialProxyChargeDeps extends PlatinumChargeFeedDeps {
  /** The Kortix session box (or Browser account browser) behind a Platinum sandbox id, or null when it is not one of ours. */
  box(platinumSandboxId: string): Promise<{ accountId: string; sessionId: string } | null>;
  settle(input: SettleInput): Promise<unknown>;
}

/** The real collaborators: Platinum over HTTP, the database, the wallet. */
export const residentialProxyChargeDeps: ResidentialProxyChargeDeps = {
  ...platinumChargeFeedDeps,
  async box(platinumSandboxId) {
    const [row] = await db
      .select({ accountId: sessionSandboxes.accountId, sessionId: sessionSandboxes.sessionId })
      .from(sessionSandboxes)
      .where(and(eq(sessionSandboxes.provider, 'platinum'), eq(sessionSandboxes.externalId, platinumSandboxId)))
      .limit(1);
    if (row) return row;
    // A Browser connector account's browser (connectors/kortix-agent/browser) is
    // a Platinum sandbox whose managed exit is this same proxy: billed to the
    // workspace that opened it, labelled with its session.
    const run = await browserRunForSandbox(platinumSandboxId);
    return run && { accountId: run.accountId, sessionId: run.sessionId };
  },
  settle: settleAndCheckAutoTopup,
};

/** Debit every residential proxy charge Platinum published since the last tick. */
export function syncResidentialProxyCharges(
  deps: ResidentialProxyChargeDeps = residentialProxyChargeDeps,
): Promise<{ debited: number; skipped: number }> {
  return syncPlatinumCharges(
    {
      tag: '[residential-proxy]',
      eventType: RESIDENTIAL_PROXY_EVENT_TYPE,
      cursorKey: RESIDENTIAL_PROXY_CURSOR_KEY,
      async charge(event, amount) {
        const box = await deps.box(event.sandbox_id);
        if (!box) {
          // Another environment's box in the same Platinum org, or a test box.
          logger.info('[residential-proxy] charge for a box this deployment does not own; skipped', {
            eventId: event.id,
            platinumSandboxId: event.sandbox_id,
          });
          return 'skipped';
        }
        if (amount === 0) return 'skipped';
        const bytes = Math.max(Number(event.quantity) || 0, 0);
        await deps.settle({
          accountId: box.accountId,
          amount,
          description: `Residential proxy · ${box.sessionId} · ${(bytes / 1_000_000).toFixed(1)} MB`,
          kind: 'proxy_debit',
          key: { request: `platinum-resi:${event.id}` },
          audit: { session_id: box.sessionId, platinum_sandbox_id: event.sandbox_id, platinum_event_id: event.id, bytes },
        });
        return 'debited';
      },
    },
    deps,
  );
}
