import { expect, test } from 'bun:test';
import { mapLimit } from '../map-limit.ts';

test('empty input never invokes callback', async () => {
  let calls = 0;
  await mapLimit([], 6, async () => { calls++; });
  expect(calls).toBe(0);
});
test('bounded workers visit every item exactly once', async () => {
  for (const limit of [6, 8]) {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    const releases: (() => void)[] = [];
    const done = mapLimit(Array.from({ length: 19 }, (_, i) => i), limit, async (i) => {
      active++;
      peak = Math.max(peak, active);
      seen.push(i);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
    });
    expect(active).toBe(limit);
    while (seen.length < 19 || active) {
      releases.splice(0).forEach((release) => release());
      await Promise.resolve();
      await Promise.resolve();
    }
    await done;
    expect(peak).toBe(limit);
    expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 19 }, (_, i) => i));
  }
});
test('callback rejection propagates without cancelling other workers', async () => {
  const failure = new Error('synthetic');
  const seen: number[] = [];
  await expect(mapLimit([0, 1, 2], 2, async (i) => {
    seen.push(i);
    if (i === 0) throw failure;
  })).rejects.toBe(failure);
  expect(seen).toEqual([0, 1, 2]);
});
test('digest sees undefined items while status skips them in its callback', async () => {
  await expect(mapLimit([undefined], 6, async (item) => {
    if (item === undefined) throw new TypeError('missing session');
  })).rejects.toThrow('missing session');
  let calls = 0;
  await mapLimit([undefined, 'session'], 8, async (item) => {
    if (item === undefined) return;
    calls++;
  });
  expect(calls).toBe(1);
});
