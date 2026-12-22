import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { configureKortix } from '../core/http/config';
import { KortixWorkspaceProvider } from './route-project';
import { useSessionModelSelection, type SessionModelSelection } from './use-session-model-selection';
import { runIdentityResets } from './identity-reset-registry';
import { qk } from './query-keys';
import type { Agent } from '../core/runtime/runtime-types';
import type { ProjectSession } from '../core/rest/projects-client/sessions';

// KRTX-5912: an agent pick in a durable session is a switch of that session
// (`PUT …/sessions/:id/agent`), and the composer shows the agent the session
// saves. Without a durable session the pick stays local.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const agent = (name: string): Agent => ({ name, mode: 'primary', permission: [], options: {} });
const AGENTS = [agent('kortix'), agent('reviewer')];
const SESSION_PATH = '/v1/workspaces/synthetic-project/sessions/synthetic-project-session';
const originalFetch = globalThis.fetch;
let root: ReactTestRenderer | undefined;
let selection: SessionModelSelection | undefined;
let projectSessionId: string | undefined = 'synthetic-project-session';
let savedAgent = 'kortix';
let refuse: { status: number; body: Record<string, string> } | null = null;
const writes: Array<{ path: string; body: unknown }> = [];
const toasts: string[] = [];

function Probe() {
  selection = useSessionModelSelection({ agents: AGENTS, sessionId: 'ses_synthetic_runtime', projectSessionId, boundAgentName: 'kortix', defaultAgentName: 'kortix' });
  return null;
}
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  selection = undefined;
  globalThis.fetch = originalFetch;
  projectSessionId = 'synthetic-project-session';
  savedAgent = 'kortix';
  refuse = null;
  writes.length = 0;
  toasts.length = 0;
  runIdentityResets();
});

function mockApi() {
  configureKortix({ backendUrl: 'http://synthetic.local/v1', getToken: async () => 'synthetic-token', onToast: (_level, message) => { toasts.push(message); } });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === 'PUT' && path === `${SESSION_PATH}/agent`) {
      const body: { agent_name: string } = await request.json();
      writes.push({ path, body });
      if (refuse) return Response.json(refuse.body, { status: refuse.status });
      const previous = savedAgent;
      savedAgent = body.agent_name;
      return Response.json({ agent_name: body.agent_name, previous_agent: previous, applied_live: false });
    }
    if (request.method === 'GET' && path === SESSION_PATH) {
      return Response.json({ session_id: 'synthetic-project-session', project_id: 'synthetic-project', agent_name: savedAgent, metadata: {} });
    }
    return Response.json({ accountDefault: null, projectDefault: null, platformDefault: 'kortix/model-a', agentDefaults: {}, freeTier: false });
  }, { preconnect: originalFetch.preconnect });
}
async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root = create(createElement(QueryClientProvider, { client }, createElement(KortixWorkspaceProvider, { projectId: 'synthetic-project' }, createElement(Probe))));
  });
  // Let the session row read land.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return client;
}

test('a pick in a durable session switches it through PUT …/agent; the composer then shows the saved agent', async () => {
  mockApi();
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('kortix');
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(writes).toEqual([{ path: `${SESSION_PATH}/agent`, body: { agent_name: 'reviewer' } }]);
  expect(selection?.agent.current?.name).toBe('reviewer');
  expect(client.getQueryData<ProjectSession>(qk.project.session('synthetic-project', 'synthetic-project-session'))?.agent_name).toBe('reviewer');
  client.clear();
});

test("a refused switch toasts the server's reason and keeps the saved agent", async () => {
  mockApi();
  refuse = { status: 409, body: { error: 'This session is working. Switch the agent when it is idle, or stop it first.', code: 'SESSION_BUSY' } };
  const client = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(writes).toHaveLength(1);
  expect(toasts).toEqual(['This session is working. Switch the agent when it is idle, or stop it first.']);
  expect(selection?.agent.current?.name).toBe('kortix');
  client.clear();
});

test('the saved agent outranks a local pick: another client switched the session, this one shows it', async () => {
  mockApi();
  savedAgent = 'reviewer';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('reviewer');
  client.clear();
});

test('a composer with no durable session (a new chat) keeps the pick local and writes nothing', async () => {
  mockApi();
  projectSessionId = undefined;
  const client = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(writes).toEqual([]);
  expect(selection?.agent.current?.name).toBe('reviewer');
  client.clear();
});

test("a saved agent outside this person's roster is still the one shown", async () => {
  mockApi();
  savedAgent = 'outsider';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('outsider');
  client.clear();
});

test('a session on the workspace default shows the default, never an older local pick', async () => {
  mockApi();
  // A local pick for this thread, made before it had a durable session.
  projectSessionId = undefined;
  const local = await mount();
  await act(async () => { selection?.agent.set('reviewer'); });
  expect(selection?.agent.current?.name).toBe('reviewer');
  act(() => root?.unmount());
  local.clear();
  projectSessionId = 'synthetic-project-session';
  savedAgent = 'default';
  const client = await mount();
  expect(selection?.agent.current?.name).toBe('kortix');
  expect(writes).toEqual([]);
  client.clear();
});
