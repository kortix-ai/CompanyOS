const { describe, expect, test } = require('bun:test');

const { rendererGoneDetail, rendererGoneNeedsRecovery } = require('./renderer-recovery');

describe('renderer recovery', () => {
  test('a crash, a kill, or an OOM leaves an empty window, so it needs recovery', () => {
    for (const reason of ['crashed', 'killed', 'oom', 'abnormal-exit', 'launch-failed', 'integrity-failure']) {
      expect(rendererGoneNeedsRecovery({ reason })).toBe(true);
    }
  });

  test('a clean exit is the window closing, not a failure', () => {
    expect(rendererGoneNeedsRecovery({ reason: 'clean-exit' })).toBe(false);
  });

  test('missing details still recover rather than leave an empty window', () => {
    expect(rendererGoneNeedsRecovery(undefined)).toBe(true);
    expect(rendererGoneNeedsRecovery({})).toBe(true);
  });
});

describe('what a crash report says about the page', () => {
  const crash = { reason: 'crashed', exitCode: 5 };

  test('a page that ran out of memory reads differently from an engine fault with the same exit', () => {
    expect(rendererGoneDetail(crash, 0.949)).toBe('crashed (exit 5), JS heap 95% full');
    expect(rendererGoneDetail(crash, 0.03)).toBe('crashed (exit 5), JS heap 3% full');
  });

  test('without a reading the report names only the exit', () => {
    for (const reading of [null, undefined, NaN, Infinity, '0.9']) {
      expect(rendererGoneDetail(crash, reading)).toBe('crashed (exit 5)');
    }
  });

  test('missing details still report', () => {
    expect(rendererGoneDetail(undefined, null)).toBe('unknown (exit unknown)');
    expect(rendererGoneDetail({ reason: 'killed', exitCode: 0 }, null)).toBe('killed (exit 0)');
  });
});
