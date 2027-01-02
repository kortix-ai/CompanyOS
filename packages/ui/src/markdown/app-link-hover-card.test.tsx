/**
 * The app link card: keyboard focus on a compact app link opens it, Escape
 * closes it, and the anchor keeps its own destination. With a workspace it
 * shows the record, else what the URL says. Runs against `happy-dom`.
 */
import { afterEach, expect, jest, test } from 'bun:test';
import type { LinkDetails } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ url: 'https://app.example.test/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'navigator', 'KeyboardEvent', 'MutationObserver', 'getComputedStyle']) {
  globals[key] = key === 'window' ? win : (win as unknown as Record<string, unknown>)[key];
}

const { IntlTestProvider } = await import('../test-utils/intl');
const { SessionIdsProvider } = await import('../providers/session-ids');
const { linkDetailsKey } = await import('./app-link-details');
const { UnifiedMarkdown } = await import('./unified-markdown');

const HREF = 'https://github.com/example/project/pull/123';
const PROJECT = 'aaaaaaaa-0000-4000-8000-000000000002';
const PULL: LinkDetails = {
  kind: 'pull_request', title: 'Move prompts into packages', place: null, description: null, state: { type: 'merged', name: null },
  author: { name: 'octo', avatar_url: null }, assignee: null, created_at: '2026-01-02T00:00:00Z', updated_at: null, closed_at: '2026-01-03T00:00:00Z',
  additions: 1018, deletions: 105, changed_files: 23, language: null, stars: null,
};
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
  document.body.innerHTML = '';
});

/** Renders the markdown, focuses its link and returns the link with its open card. */
async function openCard(content: string, details?: LinkDetails | null) {
  jest.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host as unknown as HTMLElement);
  const markdown = <UnifiedMarkdown trust="untrusted" content={content} />;
  const client = new QueryClient();
  client.setQueryData(qk.project.summary(PROJECT), { project_id: PROJECT, experimental: { kortix_v2_ux: true } });
  const href = /https:[^\s)]+/.exec(content)![0];
  for (const depth of ['public', 'viewer'] as const) client.setQueryData(linkDetailsKey(PROJECT, href, depth), details);
  await act(async () =>
    root!.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        {details === undefined ? markdown : (
          <QueryClientProvider client={client}>
            <SessionIdsProvider projectId={PROJECT}>{markdown}</SessionIdsProvider>
          </QueryClientProvider>
        )}
      </IntlTestProvider>,
    ),
  );
  const anchor = host.querySelector('a') as unknown as HTMLAnchorElement;
  await act(async () => {
    anchor.focus();
    jest.advanceTimersByTime(400);
  });
  return { anchor, card: () => document.querySelector('[data-slot="hover-card-content"]') };
}

test('without a workspace the card says what the URL says; Escape closes it', async () => {
  const { anchor, card } = await openCard(`See ${HREF}`);
  expect(anchor.getAttribute('href')).toBe(HREF);
  expect(anchor.getAttribute('target')).toBe('_blank');
  expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
  expect(anchor.hasAttribute('title')).toBe(false);
  expect(card()!.textContent).toBe('example/project #123Pull request');

  await act(async () => {
    anchor.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event);
    jest.advanceTimersByTime(400);
  });
  expect(card()).toBeNull();
});

test('a pull request shows its title, place, author, size and state, and its mark the state colour', async () => {
  const { anchor, card } = await openCard(`See ${HREF}`, PULL);
  const text = card()!.textContent ?? '';
  for (const part of ['Move prompts into packages', 'example/project #123', 'octo', '+1018', '−105', '23 files', 'Merged']) {
    expect(text).toContain(part);
  }
  expect(text).not.toContain('https://');
  // Information only: nothing in the card takes focus, so Tab never strands a control.
  expect(card()!.querySelector('a, button, [tabindex]')).toBeNull();
  expect(anchor.querySelector('svg')!.getAttribute('class')).toContain('text-kortix-purple');
});

test('a Linear issue shows its team state and assignee; unreadable, the title in its URL', async () => {
  const issue = 'https://linear.app/example/issue/ENG-42/readable-links';
  const open = await openCard(`See ${issue}`, {
    ...PULL, kind: 'linear_issue', title: 'Make links readable', state: { type: 'started', name: 'In Review' },
    author: null, assignee: { name: 'sam', avatar_url: null }, additions: null, deletions: null, changed_files: null,
  });
  for (const part of ['Make links readable', 'ENG-42', 'sam', 'In Review']) expect(open.card()!.textContent).toContain(part);
  act(() => root?.unmount());
  const shut = await openCard(`See ${issue}`, null);
  expect(shut.card()!.textContent).toBe('Readable linksLinear issue ENG-42');
});

test('a Notion page, a Google file and a Slack message show their title, place, person and time', async () => {
  const bare = { ...PULL, state: null, author: null, created_at: null, closed_at: null, additions: null, deletions: null, changed_files: null };
  const at = '2026-01-02T00:00:00Z';
  const cases: [string, LinkDetails, string[]][] = [
    ['https://app.notion.com/p/0123456789abcdef0123456789abcdef', { ...bare, kind: 'notion_page', title: 'Launch plan', place: 'Marketing / Q1', updated_at: at }, ['Launch plan', 'Notion page · Marketing / Q1', 'Updated']],
    ['https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit', { ...bare, kind: 'google_file', title: 'Budget', author: { name: 'Sam', avatar_url: null }, updated_at: at }, ['Budget', 'Google Doc', 'Sam', 'Updated']],
    ['https://example.slack.com/archives/C123/p1234567890123456', { ...bare, kind: 'slack_message', title: 'Ship it today', place: '#launch', author: { name: 'ada', avatar_url: null }, created_at: at }, ['Ship it today', 'Slack message · #launch', 'ada']],
  ];
  for (const [href, details, parts] of cases) {
    const { card } = await openCard(href, details);
    for (const part of parts) expect(card()!.textContent).toContain(part);
    act(() => root?.unmount());
  }
});

test('a link nothing could read says how to see more, not an empty card', async () => {
  const { card } = await openCard('https://example.slack.com/archives/C123/p1234567890123456', null);
  expect(card()!.textContent).toBe('Slack messageConnect a Slack account that can open this to see its details.');
});

test('a link whose card would repeat its label has none', async () => {
  for (const content of [
    'https://example.slack.com/archives/C123/p1234567890123456',
    '[the thread](https://example.slack.com/archives/C123/p1234567890123456)',
    'https://www.figma.com/design/abc123/Example',
  ]) {
    const { card } = await openCard(content);
    expect(card()).toBeNull();
    act(() => root?.unmount());
  }
  const named = await openCard('[the mockup](https://www.figma.com/design/abc123/Example)', null);
  expect(named.card()!.textContent).toBe('ExampleFigma design');
});
