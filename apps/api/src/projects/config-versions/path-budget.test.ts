/**
 * The per-process budget of paths that loads in flight hold: the count never
 * passes the ceiling; an ask that does not fit waits, first come first
 * served, until paths are given back or its signal aborts.
 */
import { expect, test } from 'bun:test';
import { PathBudget } from './path-budget';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

test('two loads over the budget: the second waits until the first gives its paths back; the two are never held at once', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(60);
  let second: (() => void) | null = null;
  const asked = budget.hold(60).then((giveBack) => (second = giveBack));
  await flush();
  expect({ inUse: budget.inUse, waiting: budget.waiting, secondHeld: second !== null }).toEqual({ inUse: 60, waiting: 1, secondHeld: false });
  giveBackFirst();
  await asked;
  expect({ inUse: budget.inUse, waiting: budget.waiting, secondHeld: second !== null }).toEqual({ inUse: 60, waiting: 0, secondHeld: true });
  second!();
  // Giving back twice gives back once.
  second!();
  giveBackFirst();
  expect(budget.inUse).toBe(0);
});

test('first come, first served: a small ask behind a waiting large one waits too, and both are granted in order once they fit', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(50);
  const granted: string[] = [];
  const large = budget.hold(80).then((giveBack) => (granted.push('large'), giveBack));
  const small = budget.hold(10).then((giveBack) => (granted.push('small'), giveBack));
  await flush();
  expect({ granted, waiting: budget.waiting, inUse: budget.inUse }).toEqual({ granted: [], waiting: 2, inUse: 50 });
  giveBackFirst();
  const [giveBackLarge, giveBackSmall] = await Promise.all([large, small]);
  expect({ granted, inUse: budget.inUse }).toEqual({ granted: ['large', 'small'], inUse: 90 });
  giveBackLarge();
  giveBackSmall();
  expect(budget.inUse).toBe(0);
});

test('a wait stops when its signal aborts: it rejects with the reason and leaves the queue, and an ask behind it that fits is granted', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(50);
  const stop = new AbortController();
  const large = budget.hold(80, stop.signal);
  const small = budget.hold(10);
  await flush();
  expect(budget.waiting).toBe(2);
  stop.abort(new Error('deadline'));
  await expect(large).rejects.toThrow('deadline');
  const giveBackSmall = await small;
  expect({ waiting: budget.waiting, inUse: budget.inUse }).toEqual({ waiting: 0, inUse: 60 });
  giveBackSmall();
  giveBackFirst();
  expect(budget.inUse).toBe(0);
});

test('an ask over the ceiling could never fit: a RangeError; a signal that aborted already holds nothing', async () => {
  const budget = new PathBudget(100);
  await expect(budget.hold(101)).rejects.toThrow(RangeError);
  await expect(budget.hold(1, AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 0, waiting: 0 });
});
