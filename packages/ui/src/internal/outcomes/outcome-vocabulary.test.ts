import { describe, expect, test } from 'bun:test';

import { OUTCOME_TITLE_MAX, truncateOutcomeTitle } from './outcome-vocabulary';

describe('truncateOutcomeTitle', () => {
  test('a short title is returned untouched', () => {
    expect(truncateOutcomeTitle('Change request #12')).toBe('Change request #12');
  });

  test('whitespace is collapsed so a newline cannot break the one-line row', () => {
    expect(truncateOutcomeTitle('Change\n  request  #12')).toBe('Change request #12');
  });

  test('a long title is cut with no space stranded before the ellipsis', () => {
    const long = 'A'.repeat(OUTCOME_TITLE_MAX) + ' tail';
    const cut = truncateOutcomeTitle(long);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).not.toContain(' …');
    expect(cut.length).toBeLessThanOrEqual(OUTCOME_TITLE_MAX + 1);
  });

  test('the cut is by character count, not by word', () => {
    // Pinned deliberately. A single unbroken run has no word boundary to find,
    // and the visible truncation is the row's CSS `truncate` span — this
    // function only caps pathological input. Same rule as `bashRowTitle`.
    expect(truncateOutcomeTitle('Z'.repeat(70))).toBe(`${'Z'.repeat(OUTCOME_TITLE_MAX)}…`);
  });
});
