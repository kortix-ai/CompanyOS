/**
 * Platinum pass-through charges: Platinum publishes what it charged Kortix in
 * its billing feed, `GET /v1/billing/events?event_type=<type>`, oldest first.
 * A meter names one event type and debits each of its events from the wallet
 * of the account that owns the sandbox, at 1× (the pass-through policy of
 * compute, platform/providers/compute-rates.ts). Meters: residential proxy
 * bytes (residential-proxy-charges.ts) and browser CAPTCHA solves
 * (captcha-solve-charges.ts).
 *
 * Exactly once per event: a meter's wallet key is `<prefix>:<event id>`, so a
 * replay (a cursor write that did not land, a leadership flap, two feeds that
 * overlap) moves no money. Each feed's cursor, the `cursor` of the last event
 * processed, is a row in kortix.platform_settings. A failed debit stops its
 * feed before that event; the next tick retries it.
 *
 * Feeds: one per Platinum control plane Kortix creates boxes on. Platinum
 * lists per control plane unless asked to merge (`regions=all`, see
 * listManagedRunningSandboxes in platform/providers/platinum.ts), so a
 * deployment with KORTIX_PLATINUM_US_REGION also reads that region's own
 * control plane, with its own cursor.
 */
import { platformSettings } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { platinumHomeOrigin, platinumJson, platinumRegionControlPlane } from '../../shared/platinum';
import { platinumUsRegion } from '../../shared/platinum-region';

const PAGE_LIMIT = 500;
// ponytail: 20 pages (10,000 charges) per feed per tick; a larger backlog drains over the next ticks.
const MAX_PAGES_PER_TICK = 20;

export interface PlatinumChargeEvent {
  id: string;
  /** The Platinum sandbox id: a session box's `session_sandboxes.external_id`, or a browser's sandbox. */
  sandbox_id: string;
  /** The event's unit: for a CAPTCHA solve, its type. */
  size_class?: string | null;
  /** Bytes through the residential IP, or the number of solves. */
  quantity: number;
  /** What Platinum charged, in micro-USD. */
  amount_micros: number;
  /** Resumes the feed right after this event. */
  cursor?: string;
}

export interface PlatinumChargePage {
  events: PlatinumChargeEvent[];
  next_cursor: string | null;
}

/** One control plane's feed: `origin` undefined is PLATINUM_API_URL. */
export interface PlatinumChargeFeed {
  cursorKey: string;
  origin?: string;
}

export interface PlatinumChargeFeedDeps {
  /** The feeds of one meter, from its base cursor key. */
  feeds(cursorKey: string): PlatinumChargeFeed[];
  /** One page of the feed, or null when this Platinum has no billing feed (404). */
  page(feed: PlatinumChargeFeed, cursor: string | null, eventType: string): Promise<PlatinumChargePage | null>;
  readCursor(key: string): Promise<string | null>;
  writeCursor(key: string, cursor: string): Promise<void>;
}

/** One Platinum charge type Kortix passes through. */
export interface PlatinumChargeMeter {
  /** Log prefix, e.g. `[residential-proxy]`. */
  tag: string;
  eventType: string;
  cursorKey: string;
  /**
   * Debit one well-formed event (`amount` in USD, ≥ 0). `skipped`: not this
   * deployment's, or nothing to debit. A throw stops the feed before it.
   */
  charge(event: PlatinumChargeEvent, amount: number): Promise<'debited' | 'skipped'>;
}

/** The real collaborators: Platinum over HTTP and the cursor rows. */
export const platinumChargeFeedDeps: PlatinumChargeFeedDeps = {
  feeds(cursorKey) {
    const region = platinumUsRegion();
    const origin = region ? platinumRegionControlPlane(region) : null;
    // A PLATINUM_API_URL that already is the region's control plane reads it as home.
    const away = region && origin && origin !== platinumHomeOrigin();
    return [{ cursorKey }, ...(away ? [{ cursorKey: `${cursorKey}.${region}`, origin }] : [])];
  },
  async page(feed, cursor, eventType) {
    const query = new URLSearchParams({ event_type: eventType, limit: String(PAGE_LIMIT) });
    if (cursor) query.set('cursor', cursor);
    try {
      return await platinumJson<PlatinumChargePage>(`/v1/billing/events?${query}`, {}, feed.origin);
    } catch (error) {
      // An older Platinum has no billing feed. Duck-typed: `PlatinumHttpError` carries `status`.
      if (error instanceof Error && (error as { status?: unknown }).status === 404) return null;
      throw error;
    }
  },
  async readCursor(key) {
    const [row] = await db
      .select({ value: platformSettings.value })
      .from(platformSettings)
      .where(eq(platformSettings.key, key));
    const cursor = (row?.value as { cursor?: unknown } | undefined)?.cursor;
    return typeof cursor === 'string' && cursor ? cursor : null;
  },
  async writeCursor(key, cursor) {
    await db
      .insert(platformSettings)
      .values({ key, value: { cursor } })
      .onConflictDoUpdate({ target: platformSettings.key, set: { value: { cursor }, updatedAt: new Date() } });
  },
};

// replica-local: feeds this process already logged as missing (404); a peer logs its own once.
const missingFeedLogged = new Set<string>();

/** Debit every charge of `meter` Platinum published since the last tick. */
export async function syncPlatinumCharges(
  meter: PlatinumChargeMeter,
  deps: PlatinumChargeFeedDeps,
): Promise<{ debited: number; skipped: number }> {
  const total = { debited: 0, skipped: 0 };
  for (const feed of deps.feeds(meter.cursorKey)) {
    try {
      await syncFeed(meter, feed, deps, total);
    } catch (error) {
      logger.error(`${meter.tag} charge sync failed; the next tick retries`, {
        feed: feed.cursorKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return total;
}

async function syncFeed(
  meter: PlatinumChargeMeter,
  feed: PlatinumChargeFeed,
  deps: PlatinumChargeFeedDeps,
  total: { debited: number; skipped: number },
): Promise<void> {
  let saved = await deps.readCursor(feed.cursorKey);
  let request = saved;
  for (let pages = 0; pages < MAX_PAGES_PER_TICK; pages++) {
    const page = await deps.page(feed, request, meter.eventType);
    if (!page) {
      if (!missingFeedLogged.has(feed.cursorKey)) {
        missingFeedLogged.add(feed.cursorKey);
        logger.warn(`${meter.tag} this Platinum has no billing feed (404); no ${meter.eventType} charge is read`, {
          feed: feed.cursorKey,
        });
      }
      return;
    }
    const events = Array.isArray(page.events) ? page.events : [];
    let resume = saved;
    let stopped = false;
    for (const event of events) {
      const outcome = await chargeEvent(meter, event);
      if (outcome === 'failed') {
        stopped = true;
        break;
      }
      total[outcome] += 1;
      resume = event.cursor || resume;
    }
    if (!stopped && page.next_cursor) resume = page.next_cursor;
    if (resume && resume !== saved) {
      await deps.writeCursor(feed.cursorKey, resume);
      saved = resume;
    }
    if (stopped || !page.next_cursor || events.length === 0) return;
    request = page.next_cursor;
  }
}

async function chargeEvent(
  meter: PlatinumChargeMeter,
  event: PlatinumChargeEvent,
): Promise<'debited' | 'skipped' | 'failed'> {
  const fields = { eventId: event.id, platinumSandboxId: event.sandbox_id };
  const amount = Number(event.amount_micros) / 1_000_000;
  if (typeof event.id !== 'string' || !event.id || !Number.isFinite(amount) || amount < 0) {
    logger.error(`${meter.tag} malformed charge skipped`, { ...fields, amountMicros: event.amount_micros });
    return 'skipped';
  }
  try {
    return await meter.charge(event, amount);
  } catch (error) {
    logger.error(`${meter.tag} debit failed; the feed stops before this charge and the next tick retries it`, {
      ...fields,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}
