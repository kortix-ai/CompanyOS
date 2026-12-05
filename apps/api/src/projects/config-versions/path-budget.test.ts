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

test('a give-back grants only the asks that then fit: of two asks of 60 that wait, one is granted and the other still waits', async () => {
  const budget = new PathBudget(100);
  const giveBackFirst = await budget.hold(60);
  const granted: string[] = [];
  const b = budget.hold(60).then((giveBack) => (granted.push('b'), giveBack));
  const c = budget.hold(60).then((giveBack) => (granted.push('c'), giveBack));
  await flush();
  giveBackFirst();
  const giveBackB = await b;
  await flush();
  expect({ granted, inUse: budget.inUse, waiting: budget.waiting }).toEqual({ granted: ['b'], inUse: 60, waiting: 1 });
  giveBackB();
  const giveBackC = await c;
  expect({ granted, inUse: budget.inUse, waiting: budget.waiting }).toEqual({ granted: ['b', 'c'], inUse: 60, waiting: 0 });
  giveBackC();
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
  // The aborted ask left the queue, and the small one behind it was granted at once (an ask left behind would block it for ever).
  expect({ waiting: budget.waiting, inUse: budget.inUse }).toEqual({ waiting: 0, inUse: 60 });
  const giveBackSmall = await small;
  giveBackSmall();
  giveBackFirst();
  expect(budget.inUse).toBe(0);
});

test('an ask over the ceiling could never fit: a RangeError at once, and it never waits; a signal that aborted already holds nothing', async () => {
  const budget = new PathBudget(100);
  const over = budget.hold(101);
  // Refused before the queue: an ask there would wait for ever, and so would an await of it.
  expect(budget.waiting).toBe(0);
  await expect(over).rejects.toThrow(RangeError);
  await expect(budget.hold(1, AbortSignal.abort(new Error('gone')))).rejects.toThrow('gone');
  expect({ inUse: budget.inUse, waiting: budget.waiting }).toEqual({ inUse: 0, waiting: 0 });
});
