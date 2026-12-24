import type { ReviewItem, ReviewRisk } from './types';

export const REVIEW_ORDERS = ['default', 'newest', 'oldest', 'highest', 'lowest'] as const;
export type ReviewOrder = (typeof REVIEW_ORDERS)[number];
/** Local bounds, both included: a day (`2026-12-24`) or a minute of it (`2026-12-24T09:30`). Empty: open. */
export type ReviewDates = { from: string; to: string };
export const ALL_DATES: ReviewDates = { from: '', to: '' };

export function reviewDay(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

export function withinReviewDates(iso: string, { from, to }: ReviewDates) {
  if (!from && !to) return true;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return false;
  // Compare minutes in the viewer's time zone, including both endpoints; a day alone is all of it.
  const at = `${reviewDay(date)}T${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return (!from || at >= from) && (!to || at.slice(0, to.length) <= to);
}

const riskRank: Record<ReviewRisk, number> = { none: 0, low: 1, medium: 2, high: 3 };

export function orderReviews(items: ReviewItem[], order: ReviewOrder) {
  if (order === 'default') return items;
  return [...items].sort((a, b) => {
    const risk = riskRank[b.risk] - riskRank[a.risk];
    if (risk && (order === 'highest' || order === 'lowest')) return order === 'highest' ? risk : -risk;
    const time = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return (order === 'oldest' ? -time : time) || a.id.localeCompare(b.id);
  });
}
