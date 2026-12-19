import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { sessionStartKey, type SessionStartResult } from '@kortix/sdk';
import { useActiveSandboxProxyContext, useSession } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, memo, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The session views stay mounted across switches (KRTX-5860): a switch back to
 * one of the last three opened sessions re-shows its view instead of mounting a
 * new one, and only the visible view runs effects (stream, presence, polling).
 *
 * The view is a probe: it records each mount (its state is created once per
 * mount) and which views have their effects running, and it binds its session
 * with the real `useSession`, as the session view does, over cached ready
 * `/start` answers (one box per session).
 */

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });

let params: { id: string; sessionId?: string } = { id: 'workspace-1' };
mock.module('next/navigation', () => ({ useParams: () => params }));

const mounts: string[] = [];
const running = new Set<string>();
/** Each render of a view's session-id reader: its view's session, and the session id it reads. */
const renders: string[] = [];
const IdsProbe = memo(function IdsProbe({ sessionId }: { sessionId: string }) {
  renders.push(`${sessionId}:${useSessionIds().sessionId}`);
  return null;
});
function ProbeView({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  useState(() => mounts.push(sessionId));
  useSession(projectId, sessionId, { chatEngine: false, replayStartStash: false });
  useEffect(() => {
    running.add(sessionId);
    return () => {
      running.delete(sessionId);
    };
  }, [sessionId]);
  return (
    <p data-session={sessionId}>
      {sessionId}
      <IdsProbe sessionId={sessionId} />
    </p>
  );
}
mock.module('./[sessionId]/project-session-view', () => ({ ProjectSessionRoute: ProbeView }));

const { SessionIdsProvider, useSessionIds } = await import('@kortix/ui');
const { default: SessionsLayout } = await import('./layout');
// The session list's boundary paints the project mark, which reads the signed-in user.
const { AuthProvider } = await import('@/features/providers/auth-provider');
const { default: SessionLoading } = await import('./[sessionId]/loading');

/** Reads the tab's runtime the way the computer, files, terminal and git panels do. */
function RuntimeProbe() {
  return <output data-runtime={useActiveSandboxProxyContext().serverUrl} />;
}

function readyOn(sessionId: string): SessionStartResult {
  return {
    stage: 'ready',
    agent_name: 'default',
    retriable: false,
    sandbox: {
      sandbox_id: sessionId,
      session_id: sessionId,
      project_id: 'workspace-1',
      account_id: 'acct',
      provider: 'platinum',
      external_id: `sbx_${sessionId}`,
      base_url: null,
      status: 'active',
      config: {},
      metadata: {},
      last_used_at: null,
      created_at: '2026-12-19T00:00:00Z',
      updated_at: '2026-12-19T00:00:00Z',
    },
    runtime_session_id: `ses_${sessionId}`,
    runtime_url: `/p/sbx_${sessionId}/8000`,
    reason: 'unchanged',
  };
}

let host: HTMLElement;
let root: Root;
let queryClient: QueryClient;

function open(sessionId?: string) {
  params = { id: 'workspace-1', sessionId };
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          {/* The app's provider: the route's ids (KortixUiProvider). */}
          <SessionIdsProvider projectId="workspace-1" sessionId={sessionId}>
            <SessionsLayout>
              <SessionLoading />
            </SessionsLayout>
          </SessionIdsProvider>
          <RuntimeProbe />
        </AuthProvider>
      </QueryClientProvider>,
    );
  });
}

/** The kept views in DOM order, each with whether it is shown. */
function views() {
  return [...host.querySelectorAll<HTMLElement>('[data-session]')].map(
    (el) => `${el.dataset.session}${el.style.display === 'none' ? ' (hidden)' : ''}`,
  );
}

function reset() {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  // A fresh ready answer is served from cache, so no /start fetch runs.
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const id of ['A', 'B', 'C', 'D']) queryClient.setQueryData(sessionStartKey('workspace-1', id), readyOn(id));
  mounts.length = 0;
  renders.length = 0;
  running.clear();
}
reset();

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  reset();
});
afterAll(() => mock.restore());

test('a switch back to one of the last three opened sessions mounts no new view', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C']);
  // DOM order is the order of first open: showing a view never moves it.
  expect(views()).toEqual(['A (hidden)', 'B', 'C (hidden)']);
});

test('a switch back renders the shown view reader no more, and each reads its own view ids (KRTX-5862)', () => {
  open('A');
  open('B');
  renders.length = 0;
  open('A');
  // The shown view is not rendered again for the navigation: its reveal is a visibility change.
  expect(renders.filter((r) => r.startsWith('A:'))).toEqual([]);
  // A view renders with its own ids, never the route's (React renders a newly hidden view once, idle).
  expect(renders).toEqual(['B:B']);
  renders.length = 0;
  open('B');
  expect(renders).toEqual(['A:A']);
});

test('only the visible view runs its effects', () => {
  open('A');
  open('B');
  expect([...running]).toEqual(['B']);
  open('A');
  expect([...running]).toEqual(['A']);
});

test('the shown view binds the tab to its own computer, also when it was kept hidden', () => {
  const runtime = () => host.querySelector<HTMLElement>('[data-runtime]')?.dataset.runtime ?? '';
  open('A');
  expect(runtime()).toContain('/p/sbx_A/');
  open('B');
  expect(runtime()).toContain('/p/sbx_B/');
  open('A');
  expect(runtime()).toContain('/p/sbx_A/');
  open(undefined);
  expect(runtime()).not.toContain('/p/sbx_');
});

test('a fourth session evicts the least recently shown one, which mounts again when reopened', () => {
  open('A');
  open('B');
  open('C');
  open('A');
  open('D');
  expect(views()).toEqual(['A (hidden)', 'C (hidden)', 'D']);
  open('B');
  expect(mounts).toEqual(['A', 'B', 'C', 'D', 'B']);
  expect(views()).toEqual(['A (hidden)', 'D (hidden)', 'B']);
});

test('the session list hides every kept view and its boundary paints the project mark', () => {
  open('A');
  open(undefined);
  expect(views()).toEqual(['A (hidden)']);
  expect(running.size).toBe(0);
  expect(host.querySelector('[data-slot="project-pending-screen"]')).not.toBeNull();
});

test('the session boundary draws nothing beside the view while the segment loads', () => {
  open('A');
  expect(host.querySelector('[data-slot="project-pending-screen"]')).toBeNull();
  expect(views()).toEqual(['A']);
});
