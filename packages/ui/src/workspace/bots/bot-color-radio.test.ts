import { describe, expect, test } from 'bun:test';

import { createPickSaver, radioStep } from './bot-modal-general';

describe('Bot color radio group keys', () => {
  test('arrows move one swatch and wrap; Home and End jump; other keys do nothing', () => {
    expect(radioStep('ArrowRight', 0, 7)).toBe(1);
    expect(radioStep('ArrowDown', 6, 7)).toBe(0);
    expect(radioStep('ArrowLeft', 0, 7)).toBe(6);
    expect(radioStep('ArrowUp', 3, 7)).toBe(2);
    expect(radioStep('Home', 4, 7)).toBe(0);
    expect(radioStep('End', 1, 7)).toBe(6);
    expect(radioStep('Tab', 1, 7)).toBeNull();
  });

  test('right to left swaps the horizontal arrows', () => {
    expect(radioStep('ArrowLeft', 0, 7, true)).toBe(1);
    expect(radioStep('ArrowRight', 0, 7, true)).toBe(6);
  });
});

/** A hand-driven clock: `tick` runs every timer due by then. */
function fakeTimers() {
  let now = 0;
  let id = 0;
  const due = new Map<number, { at: number; run: () => void }>();
  return {
    set: (run: () => void, ms: number) => {
      due.set(++id, { at: now + ms, run });
      return id;
    },
    clear: (handle: unknown) => void due.delete(handle as number),
    tick(ms: number) {
      now += ms;
      for (const [key, timer] of [...due]) {
        if (timer.at > now) continue;
        due.delete(key);
        timer.run();
      }
    },
  };
}

describe('Bot color saves', () => {
  test('a run of arrow-key picks saves once, the last pick, 500 ms after it', () => {
    const timers = fakeTimers();
    const saves: Array<string | null> = [];
    const saver = createPickSaver<string | null>((value) => saves.push(value), 500, timers);
    saver.later('#a');
    timers.tick(300);
    saver.later('#b');
    timers.tick(300);
    saver.later(null);
    timers.tick(499);
    expect(saves).toEqual([]);
    timers.tick(1);
    expect(saves).toEqual([null]);
  });

  test('a click saves at once and drops the waiting pick', () => {
    const timers = fakeTimers();
    const saves: Array<string | null> = [];
    const saver = createPickSaver<string | null>((value) => saves.push(value), 500, timers);
    saver.later('#a');
    saver.now('#b');
    expect(saves).toEqual(['#b']);
    timers.tick(1000);
    expect(saves).toEqual(['#b']);
  });

  test('flush saves a waiting pick once; with none it saves nothing', () => {
    const timers = fakeTimers();
    const saves: Array<string | null> = [];
    const saver = createPickSaver<string | null>((value) => saves.push(value), 500, timers);
    saver.flush();
    saver.later('#a');
    saver.flush();
    saver.flush();
    timers.tick(1000);
    expect(saves).toEqual(['#a']);
  });
});
