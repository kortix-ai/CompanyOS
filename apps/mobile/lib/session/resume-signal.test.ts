import { describe, expect, test } from 'bun:test';

import { RESUME_RECONNECT_AFTER_MS, resumeSignal } from './resume-signal';

describe('resumeSignal', () => {
  test('a quick glance away keeps the stream', () => {
    expect(resumeSignal(1_000, 1_000 + RESUME_RECONNECT_AFTER_MS - 1)).toBe('visible');
  });

  test('a longer stay in the background reconnects at once', () => {
    expect(resumeSignal(1_000, 1_000 + RESUME_RECONNECT_AFTER_MS)).toBe('retry');
  });

  test('no background time recorded (first activation) keeps the SDK rule', () => {
    expect(resumeSignal(null, 50_000)).toBe('visible');
  });
});
