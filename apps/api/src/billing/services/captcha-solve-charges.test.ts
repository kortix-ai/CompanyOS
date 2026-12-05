// CAPTCHA solve billing: the sync tick against a fake Platinum billing feed
// (served at the `fetch` boundary, so the real Platinum client builds the
// requests), an in-memory cursor row, a wallet that answers a repeated key as
// a replay, and the runs' solve counts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { config } from '../../config';
import type { SettleInput } from '../wallet';
import type { PlatinumChargeEvent } from './platinum-charge-feed';
import {
  CAPTCHA_SOLVE_CURSOR_KEY,
  captchaSolveChargeDeps,
  syncCaptchaSolveCharges,
  type CaptchaSolveChargeDeps,
} from './captcha-solve-charges';

const RUNS: Record<string, { runId: string; accountId: string; sessionId: string; browserAccountId: string | null }> = {
  sbx_browser_a: { runId: 'run-a', accountId: '00000000-0000-4000-8000-00000000000a', sessionId: 'session-a', browserAccountId: 'acct-a' },
  sbx_browser_b: { runId: 'run-b', accountId: '00000000-0000-4000-8000-00000000000b', sessionId: 'session-b', browserAccountId: null },
};

const solve = (id: string, sandboxId: string, cursor: string, type: string, amountMicros: number): PlatinumChargeEvent => ({
  id,
  sandbox_id: sandboxId,
  size_class: type,
  quantity: 1,
  amount_micros: amountMicros,
  cursor,
});

// Two pages. `sbx_other` is a browser of another deployment in the same Platinum org.
const FEED: Record<string, { events: PlatinumChargeEvent[]; next_cursor: string | null }> = {
  '': {
    events: [solve('bill_captcha:brw_a:s1', 'sbx_browser_a', 'c1', 'turnstile', 5_000), solve('bill_captcha:brw_x:s2', 'sbx_other', 'c2', 'turnstile', 5_000)],
    next_cursor: 'c2',
  },
  c2: { events: [solve('bill_captcha:brw_b:s3', 'sbx_browser_b', 'c3', 'recaptcha_v2', 7_000)], next_cursor: null },
  c3: { events: [], next_cursor: null },
};

let requests: URL[];
let cursors: Map<string, string>;
let walletKeys: Set<string>;
let settled: SettleInput[];
let counted: Array<[string, number, number]>;
let failCount: boolean;
let originalUrl: typeof config.PLATINUM_API_URL;
let originalKey: typeof config.PLATINUM_API_KEY;

function deps(): CaptchaSolveChargeDeps {
  return {
    ...captchaSolveChargeDeps,
    feeds: () => [{ cursorKey: CAPTCHA_SOLVE_CURSOR_KEY }],
    readCursor: async (key) => cursors.get(key) ?? null,
    writeCursor: async (key, cursor) => {
      cursors.set(key, cursor);
    },
    run: async (id) => RUNS[id] ?? null,
    // The wallet's idempotency: a key it already holds moves no money and answers `replayed`.
    settle: async (input) => {
      const key = input.key!.request;
      if (walletKeys.has(key)) return { replayed: true };
      walletKeys.add(key);
      settled.push(input);
      return { replayed: false };
    },
    counted: async (runId, solves, micros) => {
      if (failCount) throw new Error('database unavailable');
      counted.push([runId, solves, micros]);
    },
  };
}

beforeEach(() => {
  requests = [];
  cursors = new Map();
  walletKeys = new Set();
  settled = [];
  counted = [];
  failCount = false;
  originalUrl = config.PLATINUM_API_URL;
  originalKey = config.PLATINUM_API_KEY;
  config.PLATINUM_API_URL = 'https://api.platinum.test';
  config.PLATINUM_API_KEY = 'pt_test_key';
  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    requests.push(url);
    const page = FEED[url.searchParams.get('cursor') ?? ''];
    if (!page) return new Response(JSON.stringify({ error: 'bad cursor' }), { status: 400 });
    return new Response(JSON.stringify(page), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
});

afterEach(() => {
  config.PLATINUM_API_URL = originalUrl;
  config.PLATINUM_API_KEY = originalKey;
});

describe('syncCaptchaSolveCharges', () => {
  test('reads only successful solves, debits each browser solve once at Platinum\'s price, and adds it to the run', async () => {
    expect(await syncCaptchaSolveCharges(deps())).toEqual({ debited: 2, skipped: 1 });

    // Platinum emits no event for a failed solve; the tick asks for solves only.
    expect(requests.map((url) => `${url.pathname}?${url.searchParams.get('event_type')}`)).toEqual([
      '/v1/billing/events?browser.captcha_solve',
      '/v1/billing/events?browser.captcha_solve',
    ]);
    expect(settled.map((s) => [s.key?.request, s.accountId, s.amount, s.kind, s.description])).toEqual([
      ['platinum-captcha:bill_captcha:brw_a:s1', RUNS.sbx_browser_a.accountId, 0.005, 'captcha_debit', 'Captcha solve · session-a · turnstile'],
      ['platinum-captcha:bill_captcha:brw_b:s3', RUNS.sbx_browser_b.accountId, 0.007, 'captcha_debit', 'Captcha solve · session-b · recaptcha_v2'],
    ]);
    expect(settled[0]!.audit).toMatchObject({ run_id: 'run-a', browser_account_id: 'acct-a', captcha_type: 'turnstile', solves: 1 });
    expect(counted).toEqual([
      ['run-a', 1, 5_000],
      ['run-b', 1, 7_000],
    ]);
    expect(cursors.get(CAPTCHA_SOLVE_CURSOR_KEY)).toBe('c3');
  });

  test('a replay of the same events moves no money and counts no solve twice', async () => {
    await syncCaptchaSolveCharges(deps());
    // The cursor write did not land (or a second feed overlaps): the same page again.
    cursors.clear();
    expect(await syncCaptchaSolveCharges(deps())).toEqual({ debited: 2, skipped: 1 });
    expect(settled).toHaveLength(2);
    expect(counted).toHaveLength(2);
  });

  test('a run count that cannot be written does not hold the feed back', async () => {
    failCount = true;
    expect(await syncCaptchaSolveCharges(deps())).toEqual({ debited: 2, skipped: 1 });
    expect(settled).toHaveLength(2);
    expect(cursors.get(CAPTCHA_SOLVE_CURSOR_KEY)).toBe('c3');
  });

  test('a failed debit stops the feed before that solve; the next tick charges it', async () => {
    const healthy = deps();
    const failing: CaptchaSolveChargeDeps = {
      ...healthy,
      settle: async (input) => {
        if (input.key?.request === 'platinum-captcha:bill_captcha:brw_b:s3') throw new Error('wallet unavailable');
        return healthy.settle(input);
      },
    };
    expect(await syncCaptchaSolveCharges(failing)).toEqual({ debited: 1, skipped: 1 });
    expect(cursors.get(CAPTCHA_SOLVE_CURSOR_KEY)).toBe('c2');
    expect(await syncCaptchaSolveCharges(healthy)).toEqual({ debited: 1, skipped: 0 });
    expect(settled.map((s) => s.key?.request)).toEqual(['platinum-captcha:bill_captcha:brw_a:s1', 'platinum-captcha:bill_captcha:brw_b:s3']);
    expect(counted.map(([runId]) => runId)).toEqual(['run-a', 'run-b']);
  });
});
