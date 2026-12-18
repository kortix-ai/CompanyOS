import { describe, expect, test } from 'bun:test';

import { contextRingVisible } from './context-ring-visibility';

describe('contextRingVisible', () => {
  test('the preference off (or never set) hides the ring', () => {
    expect(contextRingVisible(false)).toBe(false);
    expect(contextRingVisible(undefined)).toBe(false);
  });

  test('the preference on shows the ring', () => {
    expect(contextRingVisible(true)).toBe(true);
  });
});
