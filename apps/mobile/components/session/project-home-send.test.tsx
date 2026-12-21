import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '@kortix/sdk';
import type { useProjectHomeSend } from './use-project-home-send';

const errors: string[] = [];
mock.module('@/components/kortix/toast-provider', () => ({ useToast: () => ({ error: (text: string) => errors.push(text) }) }));
mock.module('@/lib/notifications/registration', () => ({ requestPushPermissionOnce: async () => {} }));
mock.module('@/lib/logger', () => ({ log: { error() {} } }));
mock.module('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
const { useProjectHomeSend: useSend } = await import('./use-project-home-send');

type Connection = Parameters<typeof useProjectHomeSend>[1];
type Input = Parameters<ReturnType<typeof useProjectHomeSend>['handleDashboardSend']>[0];
const prompt: Input = { text: 'Synthetic first message', files: [], fileParts: [], model: null, picks: null, agent: null };
let result: ReturnType<typeof useProjectHomeSend> | undefined;
let tree: ReactTestRenderer | undefined;
let client: QueryClient;
let refuse = false;
const requests: Array<{ url: string; method: string; body: unknown }> = [];
const moves: Array<string | null> = [];
const originalFetch = globalThis.fetch;
const connect: Connection = {
  refreshSessionLists() {},
  firstPromptRef: { current: {} },
  navigateToSession: (id) => moves.push(id),
  setConnectError() {},
  erroredSessionRef: { current: null },
  freshSessionIdRef: { current: null },
  setConnectingProjectSessionId: (id) => {
    if (typeof id !== 'function') moves.push(id);
  },
  showUpgradeForError: () => false,
};
function Host() {
  const value = useSend('project-synthetic', connect);
  React.useEffect(() => { result = value; }, [value]);
  return null;
}
async function submit(input = prompt) {
  let accepted: boolean | undefined;
  await act(async () => { accepted = await result?.handleDashboardSend(input); });
  return accepted;
}
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  requests.length = 0;
  moves.length = 0;
  errors.length = 0;
  refuse = false;
  connect.firstPromptRef.current = {};
  connect.freshSessionIdRef.current = null;
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token' });
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
    if (refuse) return Response.json({ error: 'First submission refused', code: 'invalid_request' }, { status: 400 });
    return Response.json({ session_id: '11111111-1111-4111-8111-111111111111', project_id: 'project-synthetic', status: 'pending' });
  }, { preconnect: originalFetch.preconnect });
  await act(async () => { tree = create(<QueryClientProvider client={client}><Host /></QueryClientProvider>); });
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  result = undefined;
  client.clear();
  globalThis.fetch = originalFetch;
});

test('a successful first send posts once and opens the created session with the first-message seed', async () => {
  expect(await submit()).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ method: 'POST', body: { initial_prompt: prompt.text, session_id: '11111111-1111-4111-8111-111111111111' } });
  expect(requests[0]?.url).toMatch(/\/(projects|workspaces)\/project-synthetic\/sessions$/);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
  expect(connect.firstPromptRef.current).toEqual({ '11111111-1111-4111-8111-111111111111': { text: prompt.text, files: [] } });
  expect(errors).toEqual([]);
});

test('a refused first send leaves the draft with the caller; retry opens one conversation', async () => {
  refuse = true;
  expect(await submit()).toBe(false);
  expect(prompt.text).toBe('Synthetic first message');
  expect(moves).toEqual([]);
  expect(connect.firstPromptRef.current).toEqual({});
  expect(errors).toHaveLength(1);
  refuse = false;
  expect(await submit()).toBe(true);
  expect(requests).toHaveLength(2);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
});

test('two first sends before React renders create only one conversation', async () => {
  let accepted: Array<boolean | undefined> = [];
  await act(async () => {
    accepted = await Promise.all([result?.handleDashboardSend(prompt), result?.handleDashboardSend(prompt)]);
  });
  expect(accepted).toEqual([true, false]);
  expect(requests).toHaveLength(1);
  expect(moves).toEqual([null, '11111111-1111-4111-8111-111111111111']);
});

test('whitespace with no attachments creates no conversation or navigation', async () => {
  expect(await submit({ ...prompt, text: '   ' })).toBe(false);
  expect(requests).toEqual([]);
  expect(moves).toEqual([]);
});
