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
let automated = [slack, scheduled];
let hasMoreAutomated = false;
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: () => ({ enabled: false, isLoading: false }),
  useProjectSessionGroups: () => ({ data: [], isPending: false }),
  useWorkspaceGoals: () => ({ data: [] }),
  useProjectSession: () => ({ data: undefined }),
  useRuntimeSupports: () => false,
  useProjectSessions: (_id: string, options: { startedBy?: string; view?: string }) => {
    const rows = options.view ? [] : options.startedBy === 'me' ? [session('In-app conversation')] : options.startedBy === 'automated' ? automated : [];
    return {
      sessions: rows, data: { pages: [{ items: rows, next_cursor: null }] },
      isError: false, error: null, hasNextPage: options.startedBy === 'automated' && hasMoreAutomated, isFetchingNextPage: false,
      isFetchNextPageError: false, isScanning: false, refetch: async () => undefined,
      fetchNextPage: async () => undefined,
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
  automated = [slack, scheduled];
  hasMoreAutomated = false;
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
