interface PeriodDelta {
  label: string;
  /** Never map to colour — a cost delta has no good/bad direction. Spending
   *  less is not inherently "good", so green-up/red-down would editorialise a
   *  fact. Kept only for callers that need the sign for non-colour purposes
   *  (e.g. an aria-label or a neutral glyph), not for styling. */
  direction: 'up' | 'down' | 'flat';
}

export function formatPeriodDelta(current: number, previous: number): PeriodDelta | null {
  // A percentage against zero is meaningless, not infinite. Show nothing.
  if (previous <= 0) return null;
  const change = Math.round(((current - previous) / previous) * 100);
  if (change === 0) return { label: '0%', direction: 'flat' };
  return { label: `${change > 0 ? '+' : ''}${change}%`, direction: change > 0 ? 'up' : 'down' };
}

/** A part's share of the total as a whole percent. `<1%` for a real but tiny
 *  part, so storage at 0.02% does not read as nothing; empty for a zero total,
 *  where a share has no meaning. */
export function formatShare(part: number, total: number): string {
  if (total <= 0 || part <= 0) return total > 0 ? '0%' : '';
  const share = (part / total) * 100;
  if (share < 1) return '<1%';
  return `${Math.round(share)}%`;
}
