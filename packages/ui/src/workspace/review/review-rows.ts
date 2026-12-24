/**
 * The Review list is one list: reviews, the asks agents wait on and the access
 * requests no session carries, in one row shape. Pure, so the order, the
 * filters and the groups are tested without the page.
 */

import type { SessionAsk } from '@kortix/sdk';
import { type ReviewFacets, matchesFacets } from './review-filter-menu';
import { type ReviewDates, type ReviewOrder, withinReviewDates } from './review-order';
import { isSuggestionItem } from './map';
import { matchesQuery } from './review-reducer';
import type { ReviewItem, ReviewKind, ReviewRisk } from './types';

/** An access request no session carries, already in words. */
export interface ReviewRequest {
  /** `request:<request id>`: its row id and its `?id=`. */
  id: string;
  title: string;
  agent: string | null;
  askedAt: string;
}

export interface ReviewRow {
  id: string;
  title: string;
  at: string;
  kind: ReviewKind;
  /** Null: nothing rated it. */
  risk: ReviewRisk | null;
  /** The agent's name. Null: no agent asked, or the server does not say. */
  agent: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  item?: ReviewItem;
  ask?: SessionAsk;
  request?: ReviewRequest;
}

type SessionLabel = (sessionId: string) => string | undefined;

/** What the SDK writes when a row names no agent. */
const UNKNOWN_AGENT = 'Agent';

export function itemRow(item: ReviewItem, labelFor: SessionLabel): ReviewRow {
  return {
    id: item.id,
    title: item.title,
    at: item.createdAt,
    kind: item.kind,
    risk: item.risk ?? null,
    // A person's suggestion has no agent behind it.
    agent: item.agent === UNKNOWN_AGENT || isSuggestionItem(item) ? null : item.agent,
    sessionId: item.sessionId ?? null,
    sessionTitle: (item.sessionId && labelFor(item.sessionId)) || null,
    item,
  };
}

/** A question is answered; every other ask is allowed or denied. */
export function askRow(ask: SessionAsk, labelFor: SessionLabel): ReviewRow {
  const sessionId = ask.surface_session_id || ask.session_id || null;
  return {
    id: ask.id,
    title: ask.title,
    at: ask.asked_at,
    kind: ask.kind === 'question' ? 'decision' : 'approval',
    risk: null,
    agent: ask.agent_name ?? null,
    sessionId,
    sessionTitle: ask.session_title ?? (sessionId ? (labelFor(sessionId) ?? null) : null),
    ask,
  };
}

export function requestRow(request: ReviewRequest): ReviewRow {
  return {
    id: request.id,
    title: request.title,
    at: request.askedAt,
    kind: 'approval',
    risk: null,
    agent: request.agent,
    sessionId: null,
    sessionTitle: null,
    request,
  };
}

export interface ReviewFilters {
  query: string;
  kind: ReviewKind | 'all';
  agent: string | 'all';
  session: string | 'all';
  dates: ReviewDates;
  facets: ReviewFacets;
}

const facetsOn = (f: ReviewFacets) => f.risk.length + f.state.length + f.output.length > 0;

/** How many filters narrow the list, the search aside. */
export function filterCount(f: Omit<ReviewFilters, 'query'>): number {
  return (
    f.facets.risk.length +
    f.facets.state.length +
    f.facets.output.length +
    Number(f.kind !== 'all') +
    Number(f.agent !== 'all') +
    Number(f.session !== 'all') +
    Number(!!(f.dates.from || f.dates.to))
  );
}

/** Every filter but the facets: the filter menu counts its facet rows over these. */
export function matchesScope(row: ReviewRow, f: ReviewFilters): boolean {
  if (f.kind !== 'all' && row.kind !== f.kind) return false;
  if (f.agent !== 'all' && row.agent !== f.agent) return false;
  if (f.session !== 'all' && row.sessionId !== f.session) return false;
  if (!withinReviewDates(row.at, f.dates)) return false;
  const q = f.query.trim().toLowerCase();
  if (!q) return true;
  if (`${row.title} ${row.agent ?? ''} ${row.sessionTitle ?? ''}`.toLowerCase().includes(q)) return true;
  return !!row.item && matchesQuery(row.item, q);
}

/** Risk, state and output describe a review: with one of them on, an ask does not match. */
export function matchesRow(row: ReviewRow, f: ReviewFilters): boolean {
  if (!matchesScope(row, f)) return false;
  return !facetsOn(f.facets) || (!!row.item && matchesFacets(row.item, f.facets));
}

const RISK_RANK: Record<ReviewRisk, number> = { none: 0, low: 1, medium: 2, high: 3 };

export function orderRows(rows: readonly ReviewRow[], order: ReviewOrder): ReviewRow[] {
  const time = (row: ReviewRow) => Date.parse(row.at) || 0;
  return [...rows].sort((a, b) => {
    if (order === 'highest' || order === 'lowest') {
      const risk = RISK_RANK[b.risk ?? 'none'] - RISK_RANK[a.risk ?? 'none'];
      if (risk) return order === 'highest' ? risk : -risk;
    }
    const newer = time(b) - time(a);
    return (order === 'oldest' ? -newer : newer) || a.id.localeCompare(b.id);
  });
}

export type ReviewGrouping = 'none' | 'agent' | 'session';

export interface ReviewRowGroup {
  /** The agent's name or the session id. Null: the rows with neither. */
  key: string | null;
  /** The session's title. Null when it has none, or when the group is an agent. */
  title: string | null;
  rows: ReviewRow[];
}

/** Rows in the order given, gathered under their agent or session. The rows with none come last. */
export function groupRows(rows: readonly ReviewRow[], by: Exclude<ReviewGrouping, 'none'>): ReviewRowGroup[] {
  const groups = new Map<string | null, ReviewRowGroup>();
  for (const row of rows) {
    const key = by === 'agent' ? row.agent : row.sessionId;
    let group = groups.get(key);
    if (!group) {
      group = { key, title: null, rows: [] };
      groups.set(key, group);
    }
    if (by === 'session') group.title ??= row.sessionTitle;
    group.rows.push(row);
  }
  return [...groups.values()].sort((a, b) => Number(a.key === null) - Number(b.key === null));
}

/** The agents and sessions the rows hold, for the filter menu. */
export function filterOptions(rows: readonly ReviewRow[]): {
  agents: string[];
  sessions: { id: string; title: string | null }[];
} {
  const agents = new Set<string>();
  const sessions = new Map<string, string | null>();
  for (const row of rows) {
    if (row.agent) agents.add(row.agent);
    if (row.sessionId) sessions.set(row.sessionId, sessions.get(row.sessionId) ?? row.sessionTitle);
  }
  return {
    agents: [...agents].sort((a, b) => a.localeCompare(b)),
    sessions: [...sessions].map(([id, title]) => ({ id, title })),
  };
}

const DAY_MS = 86_400_000;

/** The open changes opened more than `days` ago, oldest first. */
export function changesOlderThan(rows: readonly ReviewRow[], days: number, now = Date.now()): ReviewRow[] {
  return orderRows(
    rows.filter((row) => row.kind === 'change' && row.item?.status === 'needs_you' && Date.parse(row.at) < now - days * DAY_MS),
    'oldest',
  );
}
