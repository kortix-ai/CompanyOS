import type { ChangeRequest } from '@kortix/sdk';
import { expect, test } from 'bun:test';

import { listedAgents, reviewMatches, reviewOrder, toggleAgent } from './review-panel-view';

const cr = (id: string, status: string, day: number, files?: number, updated = day) =>
  ({
    cr_id: id, number: day, title: `Change ${id}`, status,
    created_at: new Date(2026, 11, day, 12).toISOString(), updated_at: new Date(2026, 11, updated, 12).toISOString(),
    metadata: files === undefined ? {} : { risk: { files_changed: files } },
  }) as unknown as ChangeRequest;
const ROWS = [cr('merged', 'merged', 5, 2), cr('old', 'open', 1, 9, 8), cr('new', 'open', 3)];
const ids = (rows: ChangeRequest[]) => rows.map((row) => row.cr_id);

test('open changes come first until another order is picked; each order runs both ways', () => {
  expect(ids(reviewOrder(ROWS))).toEqual(['new', 'old', 'merged']);
  expect(ids(reviewOrder(ROWS, 'open', 'asc'))).toEqual(['old', 'new', 'merged']);
  expect(ids(reviewOrder(ROWS, 'created', 'desc'))).toEqual(['merged', 'new', 'old']);
  expect(ids(reviewOrder(ROWS, 'created', 'asc'))).toEqual(['old', 'new', 'merged']);
  expect(ids(reviewOrder(ROWS, 'updated', 'desc'))).toEqual(['old', 'merged', 'new']);
});

test('a change with no file count is last in both directions', () => {
  expect(ids(reviewOrder(ROWS, 'files', 'desc'))).toEqual(['old', 'merged', 'new']);
  expect(ids(reviewOrder(ROWS, 'files', 'asc'))).toEqual(['merged', 'old', 'new']);
});

test('checking Agents keeps the scope toggle in step', () => {
  expect(listedAgents('agent', [], 'me')).toEqual(['me']);
  expect(listedAgents('all', [], 'me')).toEqual([]);
  expect(toggleAgent(['me'], 'other', 'me')).toEqual({ scope: 'all', agents: ['me', 'other'] });
  expect(toggleAgent(['me', 'other'], 'other', 'me')).toEqual({ scope: 'agent', agents: [] });
  expect(toggleAgent(['me'], 'me', 'me')).toEqual({ scope: 'all', agents: [] });
  expect(toggleAgent([], 'other', 'me')).toEqual({ scope: 'all', agents: ['other'] });
});

test('several statuses, a date range and the search narrow together', () => {
  const match = (statuses: ChangeRequest['status'][], from: string, to: string, needle = '') => ids(ROWS.filter((row) => reviewMatches(row, needle, { statuses, dates: { from, to } })));
  expect(match(['open', 'merged'], '', '')).toEqual(['merged', 'old', 'new']);
  expect(match(['open'], '2026-12-02', '2026-12-05')).toEqual(['new']);
  expect(match([], '2026-12-03T12:01', '2026-12-05')).toEqual(['merged']);
  expect(match([], '', '', '#1')).toEqual(['old']);
});
