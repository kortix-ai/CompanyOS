import { expect, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { SessionIdsProvider } from '../providers/session-ids';
import { IntlTestProvider } from '../test-utils/intl';
import { parseKortixLink } from './kortix-link';
import { MarkdownLink } from './unified-markdown';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const id = 'cccccccc-0000-4000-8000-000000000004';
const at = (path: string) => `/workspaces/${pid}${path}`;

test('each thing of a workspace is named by its link, in every address it has', () => {
  for (const [href, kind, name] of [
    [at(`/review?id=${id}`), 'review', id],
    [at('/review?id=call%3Aabc'), 'review', 'call:abc'],
    [`https://dev.kortix.com/de${at(`/goals/${id}`)}`, 'goal', id],
    [at(`/tasks?task=${id}`), 'task', id],
    [at(`/apps?app=${id}`), 'app', id],
    [at('/agent/release-manager'), 'agent', 'release-manager'],
    [at('/settings/agents/release-manager'), 'agent', 'release-manager'],
    [at('/settings/connectors/github/github-main'), 'connector', 'github-main'],
    [`/projects/${pid}/admin/connectors?c=github-main`, 'connector', 'github-main'],
  ] as const) {
    expect(parseKortixLink(href)).toEqual({ kind, projectId: pid, id: name });
  }
  expect(parseKortixLink(at('/drive?path=Company&file=Company%2Fplan.md'))?.kind).toBe('drive');
});

test('a list, another site and a broken address are not one thing', () => {
  for (const href of [
    at('/review'),
    at('/review?id=nope'),
    at('/goals'),
    at('/tasks'),
    at('/drive'),
    at('/settings/connectors/github'),
    at('/goals/%E0%A4%A'),
    `https://example.com${at(`/goals/${id}`)}`,
    `https://kortix.com.evil.test${at(`/goals/${id}`)}`,
    'https://kortix.com/pricing',
  ]) {
    expect(parseKortixLink(href)).toBeNull();
  }
});

const goal = { record: { title: 'Ship the launch page', state: 'active', agent: null, criteria: [], updated_at: '2026-11-14T00:00:00Z', paused_at: null } };

function render(href: string, label: string, known: [QueryKey, unknown] | null, flag = true) {
  const client = new QueryClient();
  client.setQueryData(qk.project.summary(pid), { project_id: pid, experimental: { kortix_v2_ux: flag } });
  if (known) client.setQueryData(...known);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlTestProvider locale="en" onError={() => {}}>
        <SessionIdsProvider projectId={pid}>
          <MarkdownLink href={href}>{label}</MarkdownLink>
        </SessionIdsProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return html;
}
const text = (html: string) => html.replace(/<[^>]+>/g, '');
const href = at(`/goals/${id}`);
const known: [QueryKey, unknown] = [qk.project.goal(pid, id), goal];

test('a bare address reads as its title; a label and the address stay', () => {
  const bare = render(href, href, known);
  expect(text(bare)).toBe('Ship the launch page');
  const named = render(href, 'the goal', known);
  expect(text(named)).toBe('the goal');
  expect(named).toContain(`href="${href}"`);
  expect(named).toContain('data-slot="hover-card-trigger"');
});

test('with no record, or with the flag off, the link has no card', () => {
  expect(render(href, 'the goal', null)).not.toContain('hover-card-trigger');
  const off = render(href, 'the goal', known, false);
  expect(off).not.toContain('hover-card-trigger');
  expect(off).not.toContain('<svg');
});

test('a review link takes its words from the item', () => {
  const item = {
    review_item_id: id, project_id: pid, kind: 'output', status: 'needs_you', title: 'Launch copy', summary: 'Three headlines.',
    detail: {}, agent: 'writer', created_at: '2026-11-14T00:00:00Z', updated_at: '2026-11-14T00:00:00Z',
  };
  const link = at(`/review?id=${id}`);
  const html = render(link, link, [[...qk.project.reviewItemsScope(pid), 'item', id], item]);
  expect(text(html)).toBe('Launch copy');
  expect(html).toContain('text-kortix-orange');
});
