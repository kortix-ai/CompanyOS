import { describe, expect, test } from 'bun:test';

import { contextRingVisible } from './context-ring-visibility';

describe('contextRingVisible', () => {
  test('simple_workspace on and the preference off (or never set) hides the ring', () => {
    expect(contextRingVisible(true, false)).toBe(false);
    expect(contextRingVisible(true, undefined)).toBe(false);
  });

  test('simple_workspace on and the preference on shows the ring', () => {
    expect(contextRingVisible(true, true)).toBe(true);
  });

  test('simple_workspace off shows the ring whatever the preference says', () => {
    expect(contextRingVisible(false, false)).toBe(true);
    expect(contextRingVisible(false, undefined)).toBe(true);
  });
});
