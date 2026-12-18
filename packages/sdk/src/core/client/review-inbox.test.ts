import { beforeEach, expect, mock, test } from 'bun:test';
import { createKortix } from './kortix';
import { mergeChangeRequest } from '../rest/projects-client/change-requests';

const client = createKortix({ backendUrl: 'http://test.local/v1', getToken: async () => 'tok' });
const review = client.project('P').review;
const calls: { path: string; method: string; body?: unknown }[] = [];
let body: unknown;
let status: number;

beforeEach(() => {
  calls.length = 0;
  status = 200;
  globalThis.fetch = mock(async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init);
    calls.push({
      path: req.url.slice('http://test.local/v1'.length),
      method: req.method,
      ...(req.body ? { body: await req.json() } : {}),
    });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
});

test('inbox scopes page cursors, agent and filters to one workspace or account', async () => {
  body = { items: [], counts: { needs_you: 3, waiting: 2, done: 1 }, next_cursor: 'more' };
  const page = await review.inbox({ agent: 'writer & editor', kind: 'output', status: 'needs_you', session_id: 'S', limit: 1, cursor: 'a+b' });
  expect(page.counts.needs_you).toBe(3);
  expect(page.next_cursor).toBe('more');
  expect<unknown>(await client.accounts.reviewInbox('A', { risk: 'low' })).toEqual(body);
  expect(calls).toEqual([
    { path: '/workspaces/P/review/inbox?agent=writer+%26+editor&kind=output&status=needs_you&session_id=S&limit=1&cursor=a%2Bb', method: 'GET' },
    { path: '/accounts/A/review/inbox?risk=low', method: 'GET' },
  ]);
});

test('output submission, protected detail and verdict carry the exact item and revision', async () => {
  const output = {
    key: 'submit-1', subject_key: 'film', kind: 'output' as const, ask: 'Does the price stay visible?', main_index: 0,
    parts: [
      { type: 'image', path: 'cover.png', ref: 'commit' }, { type: 'video', path: 'film.mp4', ref: 'commit' },
      { type: 'diff', base: 'base', head: 'commit' }, { type: 'kortix_doc', artifact_id: 'doc' },
    ],
  };
  const action = { key: 'approve-2', expected_revision: 2, verdict: 'approve' as const };
  body = { item: { id: 'R', current_revision: 2 } };
  expect<unknown>(await review.v2.submit(output)).toEqual(body);
  expect((await review.v2.get('R')).item.current_revision).toBe(2);
  expect<unknown>(await review.v2.act('R', action)).toEqual(body);
  expect(calls).toEqual([
    { path: '/workspaces/P/review/items?v=2', method: 'POST', body: output },
    { path: '/workspaces/P/review/items/R?v=2', method: 'GET' },
    { path: '/workspaces/P/review/items/R/act?v=2', method: 'POST', body: action },
  ]);
});

test('refuses unsafe identifiers and never retries a stale acceptance', async () => {
  body = { error: 'Review changed' };
  status = 409;
  await expect(review.v2.get('..')).rejects.toThrow();
  await expect(client.workspace('.').review.inbox()).rejects.toThrow();
  await expect(review.v2.act('R', { key: 'accept', expected_revision: 1, verdict: 'approve' })).rejects.toMatchObject({ status: 409 });
  expect(calls).toHaveLength(1);
});

test('the current merge path accepts only the low risk change from the preview', async () => {
  body = {};
  const pin = { expected_head_sha: 'head', expected_base_sha: 'base', max_risk: 'low' as const };
  await mergeChangeRequest('P', 'C', pin);
  expect(calls).toEqual([{ path: '/workspaces/P/change-requests/C/merge', method: 'POST', body: pin }]);
});

test('the agent board links to the same item, excluding work awaiting another reviewer', async () => {
  const { reviewInboxNeedsYou } = await import('../rest/projects-client');
  const row = { id: 'R', kind: 'output', origin_agent: 'ops', ask: 'Check the cover', status: 'needs_you', created_at: '2026-01-01' };
  body = {
    items: [row, { ...row, id: 'W', status: 'waiting' }],
    counts: { needs_you: 5, waiting: 1, done: 0, by_agent: { ops: 5 } }, next_cursor: 'next',
  };
  const feed = reviewInboxNeedsYou(await review.inbox({ agent: 'ops' }));
  expect(feed.items).toHaveLength(1);
  expect(feed.items[0]).toMatchObject({ kind: 'review', bot_id: 'ops', title: row.ask, href: '/review?id=R' });
  expect(feed.by_bot).toEqual({ ops: 5 });
});

test('reads a historical revision without losing the current version number', async () => {
  body = { item: { id: 'R', current_revision: 3, revision: 1 } };
  const { item } = await review.v2.get('R', 1);
  expect(item.current_revision).toBe(3);
  expect(item.revision).toBe(1);
  expect(calls[0]?.path).toBe('/workspaces/P/review/items/R?v=2&revision=1');
});

test('the review keeps a document title alongside the pinned content', async () => {
  body = { item: { parts: [{ type: 'kortix_doc', title: 'Launch checklist', path: 'index.md', text: 'Check prices' }] } };
  const { item } = await review.v2.get('R');
  expect(item.parts?.[0]?.title).toBe('Launch checklist');
});

test('a retried decision identifies the original event even after another revision', async () => {
  const receipt = { item_id: 'R', revision: 1, event_id: 'event' };
  body = { item: { id: 'R', current_revision: 2 }, receipt };
  const result = await review.v2.act('R', { key: 'retry', expected_revision: 1, verdict: 'changes', feedback: 'Please revise' });
  expect(result.receipt).toEqual(receipt);
});

test('a delivery superseded by a newer revision is explicitly skipped', async () => {
  body = { item: { events: [{ event_type: 'changes', delivery: 'skipped' }] } };
  const { item } = await review.v2.get('R');
  const status: 'queued' | 'running' | 'delivered' | 'failed' | 'dead_lettered' | 'skipped' | 'succeeded' | null | undefined = item.events?.[0]?.delivery;
  expect(status).toBe('skipped');
});
