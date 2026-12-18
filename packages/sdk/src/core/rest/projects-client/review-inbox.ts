import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';
import type { NeedsYouItem, NeedsYouResponse } from './needs-you';
import type { ReviewItemRisk } from './review';

export type ReviewInboxKind = 'output' | 'change_request' | 'connector' | 'tool' | 'question' | 'permission';
export type ReviewInboxStatus = 'needs_you' | 'waiting' | 'done' | 'dismissed' | 'expired';

/** A renderer reads only the fields it knows. New media types can arrive before a client update. */
export interface ReviewInboxPart {
  type: string;
  path?: string;
  ref?: string;
  label?: string;
  title?: string;
  mime?: string;
  artifact_id?: string;
  base?: string;
  head?: string;
  patch?: string;
  text?: string;
  ready?: boolean;
  request_id?: string;
}

export interface ReviewInboxEvent {
  id?: string;
  /** A superseded event is skipped, with no session failure to retry. */
  delivery?: 'queued' | 'running' | 'delivered' | 'failed' | 'dead_lettered' | 'skipped' | 'succeeded' | null;
  actor_id?: string | null;
  event_type: string;
  revision: number;
  actor_agent: string | null;
  body: string | null;
  created_at: string;
}

export interface ReviewInboxItem {
  id: string;
  project_id: string;
  kind: ReviewInboxKind;
  source_key: string;
  ask: string;
  main_visual: ReviewInboxPart;
  status: ReviewInboxStatus;
  phase: string;
  risk: ReviewItemRisk;
  current_revision: number;
  revision?: number;
  origin_agent: string;
  origin_session_id: string | null;
  reviewer_id: string | null;
  reviewer_agent: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  outcome: string | null;
  /** Loaded only when opening the item. */
  parts?: ReviewInboxPart[];
  events?: ReviewInboxEvent[];
}

export interface ReviewInboxQuery {
  status?: ReviewInboxStatus | 'open';
  kind?: ReviewInboxKind;
  risk?: ReviewItemRisk;
  agent?: string;
  session_id?: string;
  cursor?: string;
  limit?: number;
}

export interface ReviewInboxPage {
  items: ReviewInboxItem[];
  counts: {
    needs_you: number;
    waiting: number;
    done: number;
    by_agent?: Record<string, number>;
    by_session?: Record<string, number>;
  };
  next_cursor: string | null;
}

export interface ReviewInboxSubmission {
  kind: 'output';
  /** Stable for retries of the same submission. */
  key: string;
  subject_key: string;
  ask: string;
  parts: ReviewInboxPart[];
  /** Zero-based index of the primary image, video or capture. */
  main_index: number;
  review_item_id?: string;
  expected_revision?: number;
  origin_session_id?: string;
  reviewer_id?: string;
  reviewer_agent?: string;
  require_human?: boolean;
}

export interface ReviewInboxAction {
  key: string;
  expected_revision: number;
  verdict: 'approve' | 'reject' | 'changes' | 'comment' | 'dismiss';
  feedback?: string;
}

function segment(value: string) {
  if (!value || value === '.' || value === '..') throw new Error('Invalid review path segment');
  return encodeURIComponent(value);
}

async function inbox(scope: 'workspaces' | 'accounts', id: string, query?: ReviewInboxQuery) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value != null) search.set(key, String(value));
  }
  const path = `/${scope}/${segment(id)}/review/inbox`;
  return unwrap(await backendApi.get<ReviewInboxPage>(search.size ? `${path}?${search}` : path, { showErrors: false }));
}

export function listReviewInbox(projectId: string, query?: ReviewInboxQuery) {
  return inbox('workspaces', projectId, query);
}

export function listAccountReviewInbox(accountId: string, query?: ReviewInboxQuery) {
  return inbox('accounts', accountId, query);
}

function items(projectId: string) {
  return `/workspaces/${segment(projectId)}/review/items`;
}

type Detail = { item: ReviewInboxItem };
type WriteResult = Detail & { receipt: { event_id: string; item_id: string; revision: number } };

export async function getReviewInboxItem(projectId: string, id: string, revision?: number) {
  const suffix = revision === undefined ? '' : `&revision=${revision}`;
  return unwrap(await backendApi.get<Detail>(`${items(projectId)}/${segment(id)}?v=2${suffix}`, { showErrors: false }));
}

export async function submitReviewInboxItem(projectId: string, submission: ReviewInboxSubmission) {
  return unwrap(await backendApi.post<WriteResult>(`${items(projectId)}?v=2`, submission, { showErrors: false }));
}

export async function actReviewInboxItem(projectId: string, id: string, action: ReviewInboxAction) {
  return unwrap(await backendApi.post<WriteResult>(`${items(projectId)}/${segment(id)}/act?v=2`, action, { showErrors: false }));
}

/** Present the same decisions on the agent board, preserving connector IDs used by chat. */
export function reviewInboxNeedsYou(page: ReviewInboxPage): NeedsYouResponse {
  const items = page.items.filter((row) => row.status === 'needs_you').map((row): NeedsYouItem => {
    const kind = row.kind === 'connector' || row.kind === 'tool' ? 'approval'
      : row.kind === 'output' ? 'review' : row.kind;
    return {
      id: kind === 'approval' ? `call:${row.source_key}` : `review:${row.id}`,
      kind,
      title: row.ask,
      detail: null,
      agent_name: row.origin_agent,
      bot_id: row.origin_agent,
      session_id: row.origin_session_id,
      created_at: row.created_at,
      resolved_at: null,
      href: `/review?id=${segment(row.id)}`,
    };
  });
  return { items, by_bot: page.counts.by_agent ?? {}, resolved_today: [] };
}
