import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Activity, createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { sessionStartKey, type SessionStartResult } from '../core/rest/projects-client';
import { noteSessionDeleted } from '../core/http/session-stopped';
import { getCurrentRuntimeSandboxId, setCurrentRuntime } from '../core/session/current-runtime';
import { useSession } from './runtime-hooks';

/**
 * A session keeps its `sandbox_id` (the session id) while its box changes: a
 * restored or re-provisioned session boots a new one. The view must
 * follow the new box as soon as `/start` names it. It used to key the switch on
 * `sandbox_id`, so it stayed bound to the deleted box ("Lost contact") until a
 * reload.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = 'proj_box';
const SESSION_ID = 'kses_box';

function readyOn(externalId: string, sessionId = SESSION_ID): SessionStartResult {
  return {
    stage: 'ready',
    agent_name: 'default',
    retriable: false,
    sandbox: {
      sandbox_id: sessionId,
      session_id: sessionId,
      project_id: PROJECT_ID,
      account_id: 'acct',
      provider: 'platinum',
      external_id: externalId,
      base_url: null,
      status: 'active',
      config: {},
      metadata: {},
      last_used_at: null,
      created_at: '2026-10-09T00:00:00Z',
      updated_at: '2026-10-09T00:00:00Z',
    } as unknown as NonNullable<SessionStartResult['sandbox']>,
    runtime_session_id: 'ses_box',
    runtime_url: `/p/${externalId}/8000`,
    reason: 'unchanged',
  };
}

let renderer: ReactTestRenderer | null = null;
let queryClient: QueryClient;

function mount(node: ReactNode) {
  act(() => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient }, node));
  });
}

beforeEach(() => {
  setCurrentRuntime(null);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  queryClient.clear();
});

describe('useSession follows the session to a new box', () => {
  test('a ready answer naming a new box re-points the runtime without a reload', async () => {
    // A fresh ready answer is served from cache for 30 s, so no /start fetch runs.
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_old'));
    function Host() {
      useSession(PROJECT_ID, SESSION_ID, { chatEngine: false, replayStartStash: false });
      return null;
    }
    mount(createElement(Host));
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_old');

    // Stop deleted the old box; the wake booted a new one under the same sandbox id.
    await act(async () => {
      queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_new'));
      // React Query notifies its observers on the next tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_new');
  });
});

describe('useSession after its session is deleted', () => {
  test('stops /start and leaves the box, so nothing reads the deleted session', async () => {
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, SESSION_ID), readyOn('sbx_live'));
    const seen: boolean[] = [];
    function Host() {
      seen.push(useSession(PROJECT_ID, SESSION_ID, { chatEngine: false, replayStartStash: false }).switched);
      return null;
    }
    mount(createElement(Host));
    expect(seen.at(-1)).toBe(true);
    const start = () => queryClient.getQueryCache().find({ queryKey: sessionStartKey(PROJECT_ID, SESSION_ID) });
    expect(start()?.isDisabled()).toBe(false);

    await act(async () => {
      noteSessionDeleted('kses_other');
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(seen.at(-1)).toBe(true);

    await act(async () => {
      noteSessionDeleted(SESSION_ID);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(seen.at(-1)).toBe(false);
    expect(start()?.isDisabled()).toBe(true);
  });
});

// A web session view kept mounted behind the visible one (KRTX-5860) is hidden by an `<Activity>`:
// its effects run their cleanups (the view leaves the runtime) and run again when it is shown.
describe('useSession in a session view hidden and shown again', () => {
  test('a switch back to a kept session points the runtime at its box again', async () => {
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_a'), readyOn('sbx_a', 'kses_a'));
    queryClient.setQueryData(sessionStartKey(PROJECT_ID, 'kses_b'), readyOn('sbx_b', 'kses_b'));
    function Host({ sessionId }: { sessionId: string }) {
      useSession(PROJECT_ID, sessionId, { chatEngine: false, replayStartStash: false });
      return null;
    }
    const views = (shown: string) =>
      ['kses_a', 'kses_b'].map((id) =>
        createElement(Activity, {
          key: id,
          mode: id === shown ? 'visible' : 'hidden',
          children: createElement(Host, { sessionId: id }),
        }),
      );
    mount(views('kses_a'));
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_a');
    const show = async (id: string) => {
      await act(async () => {
        renderer?.update(createElement(QueryClientProvider, { client: queryClient }, views(id)));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    await show('kses_b');
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_b');
    await show('kses_a');
    expect(getCurrentRuntimeSandboxId()).toBe('sbx_a');
  });
});
