import { expect, test } from 'bun:test';
import { BootTimelineRelayBodySchema, DaemonStopObservationSchema } from '../runtime-relay';

test('old boot relays remain valid', () => {
  expect(BootTimelineRelayBodySchema.safeParse({ session_id: 'synthetic', timeline: [] }).success).toBe(true);
});

test('stop observation accepts only bounded fixed fields', () => {
  const observation = { kind: 'sigkill_possible_oom', wait_status: 137, signal: 9, run_age_s: 30, restart_count: 2 };
  expect(DaemonStopObservationSchema.safeParse(observation).success).toBe(true);
  for (const extra of [{ path: '/private' }, { boot_id: 'private' }, { content: 'private' }]) {
    expect(DaemonStopObservationSchema.safeParse({ ...observation, ...extra }).success).toBe(false);
  }
  for (const extra of [{ wait_status: 256 }, { signal: -1 }, { run_age_s: Infinity }, { restart_count: 1e12 }, { kind: 'oom_confirmed' }]) {
    expect(DaemonStopObservationSchema.safeParse({ ...observation, ...extra }).success).toBe(false);
  }
});
