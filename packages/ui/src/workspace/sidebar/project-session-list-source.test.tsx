import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectSession } from '@kortix/sdk';

const win = new Window({ url: 'http://localhost/workspaces/sidebar-sources' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator,
  Event: win.Event, CustomEvent: win.CustomEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
});

function session(id: string, extra: Partial<ProjectSession> = {}): ProjectSession {
  return {
    session_id: id, project_id: 'sidebar-sources', account_id: 'account-1',
    branch_name: id, base_ref: 'dev', sandbox_provider: null, sandbox_id: null,
    sandbox_url: null, name: id, custom_name: null, agent_name: null,
    status: 'stopped', error: null, metadata: {}, runtime_sessions: [],
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}
const slack = session('slack-1', { name: 'Slack conversation', metadata: { source: 'slack' }, initiator: { type: 'channel', id: 'slack', label: 'Slack' } });
const scheduled = session('Scheduled run', { metadata: { trigger_source: 'cron' }, initiator: { type: 'trigger', id: 'nightly', label: 'nightly' } });
let personal = [session('In-app conversation')];
let automated = [slack, scheduled];
let hasMoreAutomated = false;
const fetchMoreAutomated = mock(async () => undefined);
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: () => ({ enabled: false, isLoading: false }),
  useProjectSessionGroups: () => ({ data: [], isPending: false }),
  useWorkspaceGoals: () => ({ data: [] }),
  useProjectSession: () => ({ data: undefined }),
  useRuntimeSupports: () => false,
  useProjectSessions: (_id: string, options: { startedBy?: string; view?: string }) => {
    const rows = options.view ? [] : options.startedBy === 'me' ? personal : options.startedBy === 'automated' ? automated : [];
    return {
      sessions: rows, data: { pages: [{ items: rows, next_cursor: null }] },
      isError: false, error: null, hasNextPage: options.startedBy === 'automated' && hasMoreAutomated, isFetchingNextPage: false,
      isFetchNextPageError: false, isScanning: false, refetch: async () => undefined,
      fetchNextPage: options.startedBy === 'automated' ? fetchMoreAutomated : async () => undefined,
    };
  },
}));
mock.module('../../internal/hooks/use-review-session-summary', () => ({
  useSessionNeedsYouCounts: () => ({}),
  useSessionsAwaitingAnswer: () => new Set<string>(),
}));
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { IntlTestProvider } = await import('../../test-utils/intl');
const { SidebarProvider } = await import('../../primitives/sidebar');
const { useSessionFilterStore } = await import('../../internal/stores/session-filter-store');
const { useSessionExpandedStore } = await import('../../internal/stores/session-expanded-store');
const { ProjectSessionList } = await import('./project-session-list');
let root: Root | undefined;
let client: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  client?.clear();
  useSessionFilterStore.getState().resetFilters('sidebar-sources');
  document.body.replaceChildren();
  personal = [session('In-app conversation')];
  automated = [slack, scheduled];
  hasMoreAutomated = false;
  fetchMoreAutomated.mockClear();
});

test('web sidebar defaults, additive opt-in, reset and later loaded rows use the real list caller', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client = queryClient;
  const render = () => root?.render(
    <QueryClientProvider client={queryClient}>
      <IntlTestProvider><SidebarProvider><ProjectSessionList projectId="sidebar-sources" /></SidebarProvider></IntlTestProvider>
    </QueryClientProvider>,
  );
  useSessionExpandedStore.getState().setExpanded('sidebar-sources', 'section:automated', true);
  await act(async () => render());
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).toContain('In-app conversation');
  expect(host.textContent).not.toContain('Slack conversation');
  expect(host.textContent).toContain('Automated');
  await act(async () => useSessionFilterStore.getState().toggleSourceFilter('sidebar-sources', 'slack'));
  expect(host.textContent).toContain('In-app conversation');
  expect(host.textContent).toContain('Slack conversation');
  expect(host.textContent).toContain('Scheduled run');
  const slackLink = [...host.querySelectorAll('a')].find((link) => link.textContent?.includes('Slack conversation'));
  expect(slackLink?.getAttribute('href')).toBe('/workspaces/sidebar-sources/sessions/slack-1');
  await act(async () => useSessionFilterStore.getState().resetFilters('sidebar-sources'));
  automated = [...automated, session('Slack page two', { metadata: { source: 'slack' } })];
  await act(async () => useSessionFilterStore.getState().resetFilters('sidebar-sources'));
  expect(host.textContent).not.toContain('Slack conversation');
  expect(host.textContent).not.toContain('Slack page two');
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).toContain('In-app conversation');
  await act(async () => useSessionFilterStore.getState().toggleSourceFilter('sidebar-sources', 'slack'));
  expect(host.textContent).toContain('Slack page two');
  expect(host.textContent).toContain('In-app conversation');
});

test.each([false, true])('a hidden-only page retains paging only when older rows remain: %s', async (hasMore) => {
  personal = [];
  automated = [slack];
  hasMoreAutomated = hasMore;
  useSessionExpandedStore.getState().setExpanded('sidebar-sources', 'section:automated', true);
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client = queryClient;
  const render = () => root?.render(
    <QueryClientProvider client={queryClient}>
      <IntlTestProvider><SidebarProvider><ProjectSessionList projectId="sidebar-sources" /></SidebarProvider></IntlTestProvider>
    </QueryClientProvider>,
  );
  await act(async () => render());
  expect(host.textContent).not.toContain('Slack conversation');
  const loadMore = [...host.querySelectorAll('button')].find((button) => button.textContent?.includes('Load more'));
  expect(Boolean(loadMore)).toBe(hasMore);
  if (!hasMore) {
    expect(host.textContent).toContain('No sessions match');
    return;
  }
  await act(async () => loadMore?.click());
  expect(fetchMoreAutomated).toHaveBeenCalledTimes(1);
  automated = [slack, scheduled];
  hasMoreAutomated = false;
  await act(async () => useSessionFilterStore.getState().resetFilters('sidebar-sources'));
  expect(host.textContent).toContain('Scheduled run');
  expect(host.textContent).not.toContain('Slack conversation');
  expect(host.textContent).not.toContain('Load more');
});

test('Slack opt-in exposes its section and pagination before the first Slack row is loaded', async () => {
  automated = [scheduled];
  hasMoreAutomated = true;
  useSessionFilterStore.getState().toggleSourceFilter('sidebar-sources', 'slack');
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client = queryClient;
  await act(async () => root?.render(
    <QueryClientProvider client={queryClient}>
      <IntlTestProvider><SidebarProvider><ProjectSessionList projectId="sidebar-sources" /></SidebarProvider></IntlTestProvider>
    </QueryClientProvider>,
  ));
  const slackSection = [...host.querySelectorAll('[class~="group/section"]')].find((node) => node.textContent?.startsWith('Slack'));
  expect(slackSection?.textContent).toContain('Load more');
});

test.each([false, true])('Slack opt-in stays reachable without personal rows, portaled: %s', async (portaled) => {
  personal = [];
  automated = [slack];
  const host = document.createElement('div');
  const filterSlot = portaled ? document.createElement('div') : null;
  document.body.appendChild(host);
  if (filterSlot) document.body.appendChild(filterSlot);
  root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  client = queryClient;
  await act(async () => root?.render(
    <QueryClientProvider client={queryClient}>
      <IntlTestProvider><SidebarProvider><ProjectSessionList projectId="sidebar-sources" filterSlot={filterSlot} /></SidebarProvider></IntlTestProvider>
    </QueryClientProvider>,
  ));
  expect(host.textContent).toContain('No sessions match');
  expect(host.textContent).not.toContain('Slack conversation');
  const trigger = (filterSlot ?? host).querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]');
  expect(trigger).not.toBeNull();
  await act(async () => trigger?.click());
  const source = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === 'Source');
  expect(source).toBeDefined();
  await act(async () => source?.click());
  const slackOption = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) => item.textContent?.startsWith('Slack'));
  expect(slackOption?.getAttribute('aria-checked')).toBe('false');
  await act(async () => slackOption?.click());
  expect(host.textContent).toContain('Slack conversation');
  await act(async () => useSessionFilterStore.getState().resetFilters('sidebar-sources'));
  expect(host.textContent).not.toContain('Slack conversation');
  expect((filterSlot ?? host).querySelector('button[aria-haspopup="menu"]')).not.toBeNull();
});
