import { describe, expect, test } from 'bun:test';

import { TRIGGER_ACTIVE_WINDOW_MS, TRIGGER_POLL_MS, triggersPollInterval } from './trigger-poll';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

describe('triggersPollInterval', () => {
  test('a quiet list does not poll', () => {
    expect(triggersPollInterval(undefined, NOW)).toBe(false);
    expect(triggersPollInterval([], NOW)).toBe(false);
    expect(
      triggersPollInterval([{ enabled: true, last_status: 'fired', last_fired_at: at(-3_600_000), next_fire_at: at(3_600_000) }], NOW),
    ).toBe(false);
  });

  test('a queued fire polls', () => {
    expect(triggersPollInterval([{ last_status: 'queued' }], NOW)).toBe(TRIGGER_POLL_MS);
  });

  test('a recent fire or attempt polls until the window passes', () => {
    expect(triggersPollInterval([{ last_fired_at: at(-30_000) }], NOW)).toBe(TRIGGER_POLL_MS);
    expect(triggersPollInterval([{ last_attempt_at: at(-30_000) }], NOW)).toBe(TRIGGER_POLL_MS);
    expect(triggersPollInterval([{ last_fired_at: at(-TRIGGER_ACTIVE_WINDOW_MS - 1) }], NOW)).toBe(false);
  });

  test('a fire due soon polls; a disabled trigger due soon does not', () => {
    expect(triggersPollInterval([{ enabled: true, next_fire_at: at(60_000) }], NOW)).toBe(TRIGGER_POLL_MS);
    expect(triggersPollInterval([{ enabled: true, next_fire_at: at(-5_000) }], NOW)).toBe(TRIGGER_POLL_MS);
    expect(triggersPollInterval([{ enabled: false, next_fire_at: at(60_000) }], NOW)).toBe(false);
    // A slot long past (a stale schedule) does not poll forever.
    expect(triggersPollInterval([{ enabled: true, next_fire_at: at(-3_600_000) }], NOW)).toBe(false);
  });

  test('an unreadable date is ignored', () => {
    expect(triggersPollInterval([{ last_fired_at: 'not-a-date' }], NOW)).toBe(false);
  });
});
