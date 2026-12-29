import { describe, expect, test } from 'bun:test';

import { formatPeriodDelta, formatShare } from './cost-summary-tiles';

describe('formatPeriodDelta', () => {
  test('reports a rise against the prior window', () => {
    expect(formatPeriodDelta(46.42, 37.74)).toEqual({ label: '+23%', direction: 'up' });
  });

  test('reports a fall', () => {
    expect(formatPeriodDelta(50, 100)).toEqual({ label: '-50%', direction: 'down' });
  });

  test('returns null when the prior window had no spend', () => {
    expect(formatPeriodDelta(10, 0)).toBeNull();
  });

  test('reports flat when unchanged', () => {
    expect(formatPeriodDelta(10, 10)).toEqual({ label: '0%', direction: 'flat' });
  });

  test('returns null when the prior window was negative (corrupt data guard)', () => {
    expect(formatPeriodDelta(10, -5)).toBeNull();
  });
});

describe('formatShare', () => {
  test('rounds to a whole percent', () => {
    expect(formatShare(34.02, 46.42)).toBe('73%');
  });

  test('a real but tiny part reads <1%, not 0%', () => {
    expect(formatShare(0.0055, 25.48)).toBe('<1%');
  });

  test('a zero part of a real total is 0%; any part of a zero total has no share', () => {
    expect(formatShare(0, 10)).toBe('0%');
    expect(formatShare(0, 0)).toBe('');
  });
});
