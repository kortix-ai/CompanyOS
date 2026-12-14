import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import golden from '../../../api-contract/src/__tests__/fixtures/session-log/golden21.v2.json';
import { useSyncStore } from '../browser/stores/sync-store';
import { claimSessionCacheOwnership, resetSessionCacheOwnership } from '../browser/session-sync/session-cache-ownership';
import type { Message, Part } from '../core/runtime/runtime-types';
import type { SessionLog, SessionLogThread } from '../core/session-log/types';
import { useSessionLogThread } from './use-session-log';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const source = { projectId: 'project', sessionId: 'session' };
const fixture: SessionLog = JSON.parse(JSON.stringify(golden));
let renderer: ReactTestRenderer | undefined;
let shown: SessionLogThread | null = null;

function seed(log: SessionLog = fixture, sessionId = source.sessionId) {
  const { threads, ...session } = log;
  for (const thread of threads) useSyncStore.getState().applySessionLogPage(sessionId, {
    generation: 1, session, threads: threads.map(({ messages: _messages, ...head }) => head),
    thread_id: thread.thread_id, messages: thread.messages, has_more: false,
  });
}
function mount() {
  function Probe() {
    shown = useSessionLogThread(source);
    return null;
  }
  act(() => { renderer = create(createElement(Probe)); });
}
function optimistic(threadId: string, id = 'optimistic') {
  const info: Message = { id, sessionID: threadId, role: 'user', time: { created: 2_000_000_000_000 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
  const part: Part = { id: `${id}-text`, sessionID: threadId, messageID: id, type: 'text', text: 'pending' };
  useSyncStore.getState().optimisticAdd(threadId, info, [part]);
}

beforeEach(() => { useSyncStore.getState().reset(); shown = null; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; resetSessionCacheOwnership(); });

test.each([false, true])('joins only the requested session while local rows exist (converted alias %p)', (alias) => {
  const other = structuredClone(fixture);
  for (const thread of other.threads) for (const message of thread.messages) message.message_id = `other-${message.message_id}`;
  seed(other, 'other-session');
  const own = structuredClone(fixture);
  const root = own.threads[0];
  if (!root) throw new Error('missing root');
  if (alias) root.ext = { opencode: { version: 'kortix.transcript.v1', native_id: 'converted-native-id' } };
  seed(own);
  optimistic(root.thread_id);
  mount();
  expect(shown?.messages.map((message) => message.message_id)).toEqual([
    ...root.messages.map((message) => message.message_id), 'optimistic',
  ]);
  act(() => useSyncStore.getState().optimisticRemove(root.thread_id, 'optimistic'));
  expect(shown?.messages.map((message) => message.message_id)).toEqual(root.messages.map((message) => message.message_id));
});

test('a converted alias never shows an orphan legacy fragment', () => {
  const own = structuredClone(fixture);
  const root = own.threads[0];
  if (!root) throw new Error('missing root');
  seed({ ...own, threads: [{ ...root, messages: [] }] }, 'other-session');
  root.ext = { opencode: { version: 'kortix.transcript.v1', native_id: 'converted-native-id' } };
  seed(own);
  optimistic(root.thread_id);
  mount();
  act(() => useSyncStore.getState().applyEvent({
    id: 'legacy-delta', type: 'message.part.delta',
    properties: { sessionID: root.thread_id, messageID: 'orphan', partID: 'tail', field: 'text', delta: 'tail only' },
  }));
  expect(shown?.messages.map((message) => message.message_id)).toEqual([
    ...root.messages.map((message) => message.message_id), 'optimistic',
  ]);
});

test('an equal complete snapshot restores a delta-only legacy part without another store event', () => {
  seed();
  const root = fixture.threads[0];
  if (!root) throw new Error('missing root');
  const sessionID = root.thread_id;
  const messageID = 'snapshot-reply';
  const partID = 'snapshot-text';
  const store = useSyncStore.getState();
  store.upsertMessage(sessionID, {
    id: messageID, sessionID, role: 'assistant', time: { created: 2_000_000_000_001 },
    agent: 'build', mode: 'build', modelID: 'm', providerID: 'p', path: { cwd: '/', root: '/' },
    cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  });
  mount();
  act(() => store.applyEvent({
    id: 'snapshot-delta', type: 'message.part.delta',
    properties: { sessionID, messageID, partID, field: 'text', delta: 'complete text' },
  }));
  const reply = () => shown?.messages.find((message) => message.message_id === messageID);
  expect(reply()).toBeUndefined();
  act(() => store.applyEvent({
    id: 'snapshot-full', type: 'message.part.updated',
    properties: { sessionID, time: 0, part: { id: partID, sessionID, messageID, type: 'text', text: 'complete text' } },
  }));
  expect(reply()?.blocks).toContainEqual({ id: partID, type: 'text', text: 'complete text' });
});

test('does not join legacy rows owned by a different session', () => {
  seed();
  const root = fixture.threads[0];
  if (!root) throw new Error('missing root');
  claimSessionCacheOwnership(root.thread_id, 'kortix:project/other-session');
  optimistic(root.thread_id);
  mount();
  expect(shown?.messages.map((message) => message.message_id)).toEqual(root.messages.map((message) => message.message_id));
});
