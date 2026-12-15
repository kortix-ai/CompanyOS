/**
 * Review v2, the parts with no JSX: which choice merges, the refusal text for
 * a risk change and the dismissal reasons.
 * Pure, so web tests and mobile can share them.
 */

import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;

/** A choice label that means "merge this change": the real Merge runs, not a reply. */
export function isMergeChoice(label: string): boolean {
  return /^\s*merge(\s+(it|this|now|this change))?\s*[.!]?\s*$/i.test(label);
}

/**
 * A change rated medium or high asks before it merges: M, a "Merge it"
 * choice and the header's Merge open one confirm. Low risk (and an item that
 * is not a change) merges at once and keeps Undo in its toast.
 */
export function mergeNeedsConfirm(item: ReviewItem): item is Change {
  return item.kind === 'change' && (item.risk === 'medium' || item.risk === 'high');
}

/** The choices a person may pick now: an open change the agent offered them on. */
export function changeChoices(item: ReviewItem): { label: string; recommended: boolean }[] {
  if (item.kind !== 'change' || item.status !== 'needs_you') return [];
  return (item.detail.options ?? []).slice(0, 3);
}

/** A change Review can reply on: an open change with an origin session. */
export function canReplyOn(item: ReviewItem): boolean {
  return (
    item.kind === 'change' &&
    Boolean(item.sessionId) &&
    (item.status === 'needs_you' || item.status === 'changes_requested' || item.status === 'waiting')
  );
}

/** The translation key for a refused risk change (`CR_RISK_OVERRIDE_REFUSED`'s `reason`). */
export function riskRefusalKey(reason: unknown): 'riskRefused.notRated' | 'riskRefused.highReason' | 'riskRefused.notContent' | 'riskRefused.generic' {
  if (reason === 'not_rated') return 'riskRefused.notRated';
  if (reason === 'high_reason') return 'riskRefused.highReason';
  if (reason === 'not_content') return 'riskRefused.notContent';
  return 'riskRefused.generic';
}

/** The four dismissal reasons, in the order the popover shows them. */
export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
