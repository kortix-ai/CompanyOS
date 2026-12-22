import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maxAwake, webTurns } from '../lib/web-turns';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'web-turns-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const turns = (port: number, max = 1, patienceMs?: number) => webTurns({ dir, port, max, log: () => {}, patienceMs });
const never = () => false;

test('the limit follows the memory of the machine', () => {
  const gb = 1024 ** 3;
  expect([8, 16, 24, 36, 64].map((n) => maxAwake(undefined, n * gb))).toEqual([1, 1, 2, 3, 6]);
  expect(maxAwake('4', 8 * gb)).toBe(4);
  expect(() => maxAwake('0')).toThrow('KORTIX_WORKTREE_WEB_MAX=0');
});

test('a second page waits, tells the holder, and gets the slot on release', async () => {
  const a = turns(1), b = turns(2);
  await a.take(never);
  expect(a.wanted()).toBe(false);
  let got = false;
  const waiting = b.take(never).then(() => { got = true; });
  await Bun.sleep(300);
  expect([got, a.wanted(), b.wanted()]).toEqual([false, true, false]);
  a.release();
  await waiting;
  expect(b.wanted()).toBe(false);
});

test('never more holders than the limit when five wake at once', async () => {
  let held = 0, most = 0;
  await Promise.all([1, 2, 3, 4, 5].map(async (port) => {
    const t = turns(port, 2);
    await t.take(never);
    most = Math.max(most, ++held);
    await Bun.sleep(20);
    held--;
    t.release();
  }));
  expect(most).toBe(2);
});

test('a slot left by a dead or silent process is free', async () => {
  writeFileSync(join(dir, 'awake-0'), '999999');
  await turns(1).take(never);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, 'awake-0'), old, old);
  await turns(2).take(never);
});

test('a cancelled or too long wait ends', async () => {
  await turns(1).take(never);
  await turns(2).take(() => true);
  await turns(3, 1, 0).take(never);
});
