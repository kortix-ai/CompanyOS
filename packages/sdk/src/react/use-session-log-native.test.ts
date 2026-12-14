import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import golden from '../../../api-contract/src/__tests__/fixtures/session-log/golden21.v2.json';
import { useSyncStore } from '../browser/stores/sync-store';
import type { Message, Part } from '../core/runtime/runtime-types';
import type { SessionLog, SessionLogThread } from '../core/session-log/types';
import { selectSessionLogThread } from '../core/session-log/store';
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
function mount(threadId?: string, throttleMs = 0) {
  function Probe() {
    shown = useSessionLogThread(source, threadId, { throttleMs });
    return null;
  }
  act(() => { renderer = create(createElement(Probe)); });
}
function nativeThread(threadId?: string) {
  const state = useSyncStore.getState().sessionLogs[source.sessionId];
  if (!state) throw new Error('missing seeded log');
  return selectSessionLogThread(state, threadId);
}
function optimistic(threadId: string, id = 'optimistic') {
  const info: Message = { id, sessionID: threadId, role: 'user', time: { created: 2_000_000_000_000 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } };
  const part: Part = { id: `${id}-text`, sessionID: threadId, messageID: id, type: 'text', text: 'pending' };
  useSyncStore.getState().optimisticAdd(threadId, info, [part]);
}

beforeEach(() => { useSyncStore.getState().reset(); shown = null; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; jest.useRealTimers(); });

test.each([0, 20])('native root and nested threads keep exact records, compactions and identity (pace %i)', (pace) => {
  seed();
  mount(undefined, pace);
  expect(shown).toBe(nativeThread());
  expect(shown?.messages.some((message) => message.kind === 'compaction')).toBe(true);
  const before = shown;
  act(() => useSyncStore.setState({ todos: { unrelated: [] } }));
  expect(shown).toBe(before);
  act(() => renderer?.unmount());
  const nested = fixture.threads.find((thread) => thread.parent_thread_id !== null);
  if (!nested) throw new Error('missing nested fixture');
  mount(nested.thread_id, pace);
  expect(shown).toBe(nativeThread(nested.thread_id));
});

test('legacy add, reminted echo, tombstone and removal retain the native thread', () => {
  seed();
  mount();
  const root = fixture.threads[0];
  if (!root) throw new Error('missing root');
  act(() => optimistic(root.thread_id));
  expect(shown?.messages.at(-1)?.message_id).toBe('optimistic');
  act(() => useSyncStore.getState().registerOptimisticEcho(root.thread_id, 'optimistic', 'echo'));
  const base = root.messages[0];
  if (!base) throw new Error('missing message');
  act(() => useSyncStore.getState().applySessionLogEvent(source.sessionId, {
    type: 'log.message', properties: { rev: 1, message: { ...base, message_id: 'echo', seq: 1000 } },
  }));
  expect(shown?.messages.map((message) => message.message_id)).not.toContain('optimistic');
  expect(shown?.messages.at(-1)?.message_id).toBe('echo');
  act(() => useSyncStore.getState().applySessionLogEvent(source.sessionId, {
    type: 'log.message', properties: { rev: 2, message_id: 'echo' },
  }));
  expect(shown).toBe(nativeThread());
  act(() => useSyncStore.getState().optimisticRemove(root.thread_id, 'optimistic'));
  expect(shown).toBe(nativeThread());
  act(() => optimistic(root.thread_id, 'removed'));
  expect(shown?.messages.at(-1)?.message_id).toBe('removed');
  act(() => useSyncStore.getState().optimisticRemove(root.thread_id, 'removed'));
  expect(shown).toBe(nativeThread());
});

test.each([false, true])('converted thread with native_id alias retains compatibility (alias %p)', (alias) => {
  const converted = structuredClone(fixture);
  for (const thread of converted.threads) thread.ext = {
    opencode: { version: 'kortix.transcript.v1', native_id: alias ? `alias-${thread.thread_id}` : thread.thread_id },
  };
  seed(converted);
  mount();
  expect(shown).toBe(nativeThread());
  const root = converted.threads[0];
  if (!root) throw new Error('missing root');
  act(() => optimistic(root.thread_id));
  expect(shown?.messages.at(-1)?.message_id).toBe('optimistic');
  expect(shown?.messages.slice(0, -1)).toEqual(nativeThread()?.messages);
});

test('another session with the same thread id never contributes messages, even with legacy rows', () => {
  const other = structuredClone(fixture);
  for (const thread of other.threads) for (const message of thread.messages) message.message_id = `other-${message.message_id}`;
  seed(other, 'other-session');
  seed();
  const root = fixture.threads[0];
  if (!root) throw new Error('missing root');
  optimistic(root.thread_id);
  mount();
  expect(shown?.messages.map((message) => message.message_id)).toEqual([
    ...nativeThread()?.messages.map((message) => message.message_id) ?? [], 'optimistic',
  ]);
});

test('orphan v1 delta fragments never become messages in the native thread', () => {
  seed();
  mount();
  const root = fixture.threads[0];
  if (!root) throw new Error('missing root');
  act(() => useSyncStore.getState().applyEvent({
    id: 'fragment-event', type: 'message.part.delta', properties: { sessionID: root.thread_id, messageID: 'fragment', partID: 'fragment-text', field: 'text', delta: 'tail only' },
  }));
  expect(shown).toBe(nativeThread());
});

test('paced native deltas and optimistic removal deliver the trailing value', () => {
  jest.useFakeTimers();
  const log = structuredClone(fixture);
  const root = log.threads[0];
  const target = root?.messages.find((message) => message.blocks.some((block) => block.type === 'text'));
  const block = target?.blocks.find((block) => block.type === 'text');
  if (!root || !target || !block || block.type !== 'text') throw new Error('missing text');
  target.status = 'streaming';
  seed(log);
  mount(undefined, 20);
  for (let i = 0; i < 10; i++) act(() => useSyncStore.getState().applySessionLogEvent(source.sessionId, {
    id: `delta-${i}`, type: 'log.block.delta',
    properties: { thread_id: root.thread_id, message_id: target.message_id, block_id: block.id, delta: 'x' },
  }));
  act(() => { jest.advanceTimersByTime(20); });
  expect(shown).toBe(nativeThread());
  expect(shown?.messages.find((message) => message.message_id === target.message_id)?.blocks.find((entry) => entry.id === block.id)).toMatchObject({ text: block.text + 'x'.repeat(10) });
  act(() => optimistic(root.thread_id));
  act(() => { jest.advanceTimersByTime(20); });
  expect(shown?.messages.at(-1)?.message_id).toBe('optimistic');
  act(() => useSyncStore.getState().optimisticRemove(root.thread_id, 'optimistic'));
  act(() => { jest.advanceTimersByTime(20); });
  expect(shown).toBe(nativeThread());
});

test.each([0, 20])('native mount and streamed deltas never project history to v1 rows (pace %i)', (pace) => {
  jest.useFakeTimers();
  const log = structuredClone(fixture);
  const root = log.threads[0];
  const base = root?.messages.find((message) => message.role === 'assistant');
  if (!root || !base) throw new Error('missing assistant');
  let reads = 0;
  root.messages = Array.from({ length: 500 }, (_, i) => ({
    ...base, message_id: `message-${i}`, seq: i + 1,
    get blocks() { reads++; return base.blocks; },
  }));
  const tail = root.messages.at(-1);
  if (!tail) throw new Error('missing tail');
  root.messages[root.messages.length - 1] = { ...tail, status: 'streaming', blocks: [{ id: 'tail', type: 'text', text: '' }] };
  seed(log);
  reads = 0;
  mount(undefined, pace);
  expect(shown).toBe(nativeThread());
  expect(reads).toBe(0);
  for (let i = 0; i < 10; i++) act(() => useSyncStore.getState().applySessionLogEvent(source.sessionId, {
    id: `native-delta-${i}`, type: 'log.block.delta',
    properties: { thread_id: root.thread_id, message_id: tail.message_id, block_id: 'tail', delta: 'x' },
  }));
  act(() => { jest.advanceTimersByTime(20); });
  expect(shown?.messages.at(-1)?.blocks).toEqual([{ id: 'tail', type: 'text', text: 'xxxxxxxxxx' }]);
  expect(reads).toBe(0);
  act(() => useSyncStore.setState({ todos: { unrelated: [] } }));
  act(() => { jest.advanceTimersByTime(20); });
  expect(reads).toBe(0);
});
