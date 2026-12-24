import type { ChangeRequest, ChangeRequestStatus } from '@kortix/sdk';
import { create } from 'zustand';

import { ALL_DATES, withinReviewDates, type ReviewDates } from '../review/review-order';
import type { PanelScope } from './agent-panel-context';

export const REVIEW_STATUSES = ['open', 'merged', 'closed'] as const satisfies readonly ChangeRequestStatus[];
export const REVIEW_SORTS = ['open', 'created', 'updated', 'files'] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];
export type ReviewDirection = 'asc' | 'desc';

/** How a person looks at the Review section, beside its search and its scope. An empty list narrows nothing. */
export interface ReviewPanelView {
  statuses: readonly ChangeRequestStatus[];
  /** The picked Agents, when they are neither "this Agent" nor "all Agents" (`agentName`s). */
  agents: readonly string[];
  dates: ReviewDates;
  sort: ReviewSort;
  direction: ReviewDirection;
}

const START: ReviewPanelView = { statuses: [], agents: [], dates: ALL_DATES, sort: 'open', direction: 'desc' };
const NO_FILTER = { statuses: START.statuses, agents: START.agents, dates: START.dates };

const useViews = create<{ views: Readonly<Record<string, ReviewPanelView>> }>(() => ({ views: {} }));

/** Kept while the page is open, per Agent page, so another tab and back changes nothing. */
export function useReviewPanelView(key: string) {
  const view = useViews((state) => state.views[key]) ?? START;
  const set = (next: Partial<ReviewPanelView>) => useViews.setState((state) => ({ views: { ...state.views, [key]: { ...(state.views[key] ?? START), ...next } } }));
  return { ...view, set, clear: () => set(NO_FILTER) };
}

/** The Agents whose changes are listed; empty: every Agent's (pure). */
export const listedAgents = (scope: PanelScope, picked: readonly string[], own: string): readonly string[] =>
  picked.length > 0 ? picked : scope === 'agent' ? [own] : [];

/** One Agent checked or unchecked, in the terms of the scope toggle: only this one, or none, is one of its two choices (pure). */
export function toggleAgent(listed: readonly string[], name: string, own: string): { scope: PanelScope; agents: readonly string[] } {
  const next = listed.includes(name) ? listed.filter((kept) => kept !== name) : [...listed, name];
  if (next.length === 0) return { scope: 'all', agents: [] };
  if (next.length === 1 && next[0] === own) return { scope: 'agent', agents: [] };
  return { scope: 'all', agents: next };
}

/** How many files a change touches, once the server rated it; null before. */
export function changedFiles(cr: ChangeRequest): number | null {
  const count = (cr.metadata?.risk as { files_changed?: unknown } | null | undefined)?.files_changed;
  return typeof count === 'number' ? count : null;
}

/** The list in the picked order (pure). `open` keeps open changes on top, each part by date. A change with no file count is last either way. */
export function reviewOrder(requests: readonly ChangeRequest[], sort: ReviewSort = 'open', direction: ReviewDirection = 'desc'): ChangeRequest[] {
  const sign = direction === 'desc' ? 1 : -1;
  const created = (a: ChangeRequest, b: ChangeRequest) => sign * (Date.parse(b.created_at) - Date.parse(a.created_at));
  return [...requests].sort((a, b) => {
    if (sort === 'open') return Number(b.status === 'open') - Number(a.status === 'open') || created(a, b);
    if (sort === 'updated') return sign * (Date.parse(b.updated_at) - Date.parse(a.updated_at)) || created(a, b);
    if (sort === 'files') {
      const [x, y] = [changedFiles(a), changedFiles(b)];
      if (x === null || y === null) return Number(x === null) - Number(y === null) || created(a, b);
      return sign * (y - x) || created(a, b);
    }
    return created(a, b);
  });
}

/** True when a change passes the search, the statuses and the dates (pure). */
export function reviewMatches(cr: ChangeRequest, needle: string, { statuses, dates }: Pick<ReviewPanelView, 'statuses' | 'dates'>): boolean {
  return (
    (statuses.length === 0 || statuses.includes(cr.status)) &&
    withinReviewDates(cr.created_at, dates) &&
    (cr.title.toLowerCase().includes(needle) || `#${cr.number}`.includes(needle))
  );
}
