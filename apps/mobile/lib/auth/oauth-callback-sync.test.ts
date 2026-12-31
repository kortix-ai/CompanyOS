import { beforeEach, afterEach, expect, setSystemTime, test } from 'bun:test';
import {
  isAuthCallbackExchanging,
  runAuthCallbackExchange,
  waitForAuthCallbackExchange,
  type AuthCallbackResult,
} from './oauth-callback-sync';

let start: number;
beforeEach(() => { start = Date.now(); });
afterEach(() => setSystemTime());

function deferred() {
  let resolve!: (value: AuthCallbackResult) => void;
  const promise = new Promise<AuthCallbackResult>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const firstSource of ['browser', 'deep link']) {
  test(`${firstSource} delivery owns the exchange; the other joins without consuming state`, async () => {
    const url = `kortix://auth/callback?code=synthetic-code&state=${firstSource}`;
    const pending = deferred();
    let exchanges = 0;
    const exchange = () => { exchanges++; return pending.promise; };
    const first = runAuthCallbackExchange(url, exchange);
    const duplicate = runAuthCallbackExchange(url, exchange);
    const activeWhileWaiting = isAuthCallbackExchanging();
    let settled = false;
    const waiter = waitForAuthCallbackExchange().then(() => { settled = true; });
    await Promise.resolve();
    const settledTooEarly = settled;
    pending.resolve({ ok: true });
    await waiter;
    expect(await first).toEqual({ ok: true });
    expect(await duplicate).toEqual({ ok: true });
    expect(activeWhileWaiting).toBe(true);
    expect(settledTooEarly).toBe(false);
    expect(isAuthCallbackExchanging()).toBe(false);
    const tappedAgain = async () => ({ ok: false as const, message: 'link expired' });
    expect(await runAuthCallbackExchange(url, tappedAgain)).toEqual({ ok: true });
    expect(exchanges).toBe(1);
    setSystemTime(start + 6_000);
    expect(await runAuthCallbackExchange(url, tappedAgain)).toEqual({ ok: false, message: 'link expired' });
  });
}

test('a rejected exchange does not mark the link successful, and a new link can sign in', async () => {
  const url = 'kortix://auth/callback?code=other';
  const failure = { ok: false as const, message: 'invalid or expired' };
  expect(await runAuthCallbackExchange(url, async () => failure)).toEqual(failure);
  expect(await runAuthCallbackExchange(url, async () => failure)).toEqual(failure);
  expect(await runAuthCallbackExchange(`${url}-new`, async () => ({ ok: true }))).toEqual({ ok: true });
});
