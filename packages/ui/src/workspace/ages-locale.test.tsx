import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { ChangeRequest, ProjectSession, ProjectSessionGroup } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import deMessages from '../../../../apps/web/translations/de.json';
import frMessages from '../../../../apps/web/translations/fr.json';

const win = new Window({ url: 'http://localhost/workspaces/p1/sessions' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator,
  Event: win.Event, CustomEvent: win.CustomEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
});

/** Half a minute past the hour, so a slow run cannot reach the next unit. */
const HOURS_AGO = (hours: number) => new Date(Date.now() - hours * 3_600_000 - 30_000).toISOString();

const SESSION: ProjectSession = {
  session_id: 's1', project_id: 'p1', account_id: 'a1', branch_name: 's1', base_ref: 'dev',
  sandbox_provider: null, sandbox_id: null, sandbox_url: null, name: 'Report', custom_name: null,
  agent_name: null, status: 'stopped', error: null, metadata: {}, runtime_sessions: [], group_id: 'g1',
  created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};
const SPACE: ProjectSessionGroup = {
  group_id: 'g1', name: 'Launch', position: 0, created_by: null, created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
  last_activity_at: HOURS_AGO(3), memory_updated_at: HOURS_AGO(3),
};
const CHANGE_REQUEST: ChangeRequest = {
  cr_id: 'cr1', account_id: 'a1', project_id: 'p1', number: 7, title: 'Fix', description: '', base_ref: 'dev',
  head_ref: 'fix', status: 'open', head_commit_sha: null, base_commit_sha: null, origin_session_id: null,
  created_by: 'u1', merged_at: null, merged_by: null, merge_commit_sha: null, closed_at: null, closed_by: null,
  metadata: {}, created_at: HOURS_AGO(3), updated_at: HOURS_AGO(3),
};

const query = <T,>(data: T) => ({ data, isLoading: false, isError: false, error: null, refetch: () => undefined });
const sessions = {
  ...query({ pages: [{ items: [SESSION], next_cursor: null }] }),
  sessions: [SESSION], hasNextPage: false, isPlaceholderData: false, isScanning: false,
};
const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: (_: string, flag: string) => ({ enabled: flag === 'session_groups', isLoading: false }),
  useProjectSessions: () => sessions,
  useWorkspaceSessions: () => sessions,
  useWorkspaceSessionGroups: () => query([SPACE]),
  useWorkspaceMemoryPages: () => query([]),
  useVisibleAgents: () => [],
}));
mock.module('../session/composer/composer-chat-input', () => ({ ComposerChatInput: () => null }));
const changeRequests = await import('../files/project/hooks/use-change-requests');
mock.module('../files/project/hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequest: () => query({ change_request: CHANGE_REQUEST }),
}));

const { IntlTestProvider } = await import('../test-utils/intl');
const { SidebarProvider } = await import('../primitives/sidebar');
const { TooltipProvider } = await import('../primitives/tooltip');
const { SessionsBoard } = await import('./sessions/sessions-board');
const { SpacesPage } = await import('./session-spaces/spaces-page');
const { SpaceDetailPage } = await import('./session-spaces/space-detail-page');
const { SpaceMemoryPane } = await import('./session-spaces/space-memory-pane');
const { ChangeRequestDetailDialog } = await import('../files/project/components/change-request-detail-dialog');
const { SessionTurnMeta } = await import('../session/thread/session-turn-meta');

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

const MESSAGES = { en: undefined, de: deMessages, fr: frMessages };
async function textOf(node: ReactNode, locale: keyof typeof MESSAGES) {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  await act(async () => root?.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider locale={locale} messages={MESSAGES[locale]}>
        <TooltipProvider><SidebarProvider>{node}</SidebarProvider></TooltipProvider>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await act(async () => document.querySelector<HTMLElement>('[data-testid="session-turn-meta-trigger"]')?.click());
  return document.body.textContent;
}

describe('ages follow the reader language', () => {
  const surfaces: Array<[name: string, node: () => ReactNode, english: string, german: string]> = [
    ['Sessions Board', () => <SessionsBoard projectId="p1" />, '3h', '3 Std.'],
    ['Spaces list', () => <SpacesPage projectId="p1" />, '3 hours ago', 'vor 3 Stunden'],
    ['Space session history', () => <SpaceDetailPage projectId="p1" groupId="g1" />, '3 hours ago', 'vor 3 Stunden'],
    ['Space memory', () => <SpaceMemoryPane projectId="p1" space={SPACE} />, 'Updated about 3 hours ago', 'Aktualisiert vor 3 Stunden'],
    ['change request dialog', () => <ChangeRequestDetailDialog crId="cr1" onClose={() => undefined} />, 'Proposed 3 hours ago', 'vor 3 Stunden vorgeschlagen'],
    ['turn details', () => <SessionTurnMeta endedAt={Date.parse(HOURS_AGO(3))} durationMs={null} cost={null} />, '3 hours ago', 'vor 3 Stunden'],
  ];
  test.each(surfaces)('German: %s', async (_name, node, _english, german) => {
    expect(await textOf(node(), 'de')).toContain(german);
  });
  test.each(surfaces)('English is unchanged: %s', async (_name, node, english) => {
    expect(await textOf(node(), 'en')).toContain(english);
  });
  // Intl's French age brings its own "il y a", so the sentence around it has no "à".
  test('French: change request dialog', async () => {
    expect(await textOf(<ChangeRequestDetailDialog crId="cr1" onClose={() => undefined} />, 'fr')).toContain('Proposé il y a 3 heures');
  });
});
