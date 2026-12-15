import { describe, expect, test } from 'bun:test';
import { ApiError, type BotMessage } from '@kortix/sdk';

import {
  AWAIT_REPLY_MS,
  agentChatBotId,
  agentChatPageId,
  agentChatRows,
  agentChatThreads,
  chatHasThreads,
  earlierChatSessionIds,
  noticePlainText,
  sendErrorKey,
  threadExcerpt,
  threadWorkSessions,
  workingThreadIds,
} from './agent-chat';

const NOW = Date.parse('2026-12-14T12:00:00Z');

let seq = 0;
function message(over: Partial<BotMessage> & { message_id: string }): BotMessage {
  seq += 1;
  return {
    chat_id: 'chat-1',
    seq,
    author: 'person',
    user_id: 'user-1',
    session_id: null,
    run_id: null,
    task_id: null,
    thread_root_id: null,
    text: 'text',
    files: [],
    source: 'person',
    created_at: new Date(NOW - 60 * 60_000).toISOString(),
    ...over,
  };
}

describe('agent chat page id', () => {
  test('round-trips the Agent id and refuses other pages', () => {
    expect(agentChatPageId('researcher')).toBe('page:agent:researcher');
    expect(agentChatBotId('page:agent:researcher')).toBe('researcher');
    expect(agentChatBotId('page:review')).toBeNull();
    expect(agentChatBotId('page:agent:')).toBeNull();
    expect(agentChatBotId(null)).toBeNull();
  });
});

describe('chatHasThreads', () => {
  test('a chat with workers (even none) has threads; an older server sends none', () => {
    expect(chatHasThreads({ workers: [] })).toBe(true);
    expect(chatHasThreads({})).toBe(false);
  });
});

describe('agentChatThreads', () => {
  test('groups replies under their root in seq order, and keeps a reply whose root is not loaded', () => {
    const a = message({ message_id: 'a' });
    const b = message({ message_id: 'b' });
    const a1 = message({ message_id: 'a1', thread_root_id: 'a', author: 'agent', source: 'cli' });
    const orphan = message({ message_id: 'x1', thread_root_id: 'x' });
    const threads = agentChatThreads([orphan, a1, b, a]);
    expect(threads.map((t) => t.rootId)).toEqual(['a', 'b', 'x']);
    expect(threads[0]!.replies.map((m) => m.message_id)).toEqual(['a1']);
    expect(threads[2]!.root).toBeNull();
    expect(threads[2]!.replies.map((m) => m.message_id)).toEqual(['x1']);
  });
});

describe('workingThreadIds', () => {
  test('a running worker works; a done one does not', () => {
    const root = message({ message_id: 'r', author: 'agent' });
    const threads = agentChatThreads([root]);
    const worker = { run_id: 'run', session_id: 's', thread_root_id: 'r', created_at: '' };
    expect([...workingThreadIds({ workers: [{ ...worker, status: 'running' }] }, threads, NOW)]).toEqual(['r']);
    expect([...workingThreadIds({ workers: [{ ...worker, status: 'done' }] }, threads, NOW)]).toEqual([]);
  });

  test('a fresh person message waits for its reply; an old one or an answered one does not', () => {
    const fresh = message({ message_id: 'f', created_at: new Date(NOW - 1_000).toISOString() });
    const old = message({ message_id: 'o', created_at: new Date(NOW - AWAIT_REPLY_MS - 1).toISOString() });
    const asked = message({ message_id: 'q', created_at: new Date(NOW - 1_000).toISOString() });
    const answer = message({ message_id: 'q1', thread_root_id: 'q', author: 'agent', source: 'auto' });
    const ids = workingThreadIds({ workers: [] }, agentChatThreads([fresh, old, asked, answer]), NOW);
    expect([...ids]).toEqual(['f']);
  });
});

describe('agentChatRows', () => {
  test('a thread reads root, replies, then a footer with its count and state', () => {
    const r = message({ message_id: 'r' });
    const r1 = message({ message_id: 'r1', thread_root_id: 'r', author: 'agent', source: 'auto' });
    const rows = agentChatRows(agentChatThreads([r, r1]), new Set(), new Set(['r']));
    expect(rows.map((row) => row.key)).toEqual(['r', 'r1', 'footer:r']);
    expect(rows[0]).toMatchObject({ first: true });
    expect(rows[1]).toMatchObject({ first: false });
    expect(rows[2]).toMatchObject({ replyCount: 1, working: true });
  });

  test('a long thread folds to its newest three replies until expanded', () => {
    const r = message({ message_id: 'r' });
    const replies = Array.from({ length: 6 }, (_, i) => message({ message_id: `r${i}`, thread_root_id: 'r' }));
    const threads = agentChatThreads([r, ...replies]);
    const folded = agentChatRows(threads, new Set(), new Set());
    expect(folded.map((row) => row.key)).toEqual(['r', 'earlier:r', 'r3', 'r4', 'r5', 'footer:r']);
    expect(folded[1]).toMatchObject({ count: 3 });
    expect(agentChatRows(threads, new Set(['r']), new Set())).toHaveLength(8);
  });

  test('a lone notice is a line with no footer', () => {
    const notice = message({ message_id: 'n', author: 'agent', source: 'notice' });
    expect(agentChatRows(agentChatThreads([notice]), new Set(), new Set()).map((row) => row.key)).toEqual(['n']);
  });
});

describe('threadExcerpt', () => {
  test('one line, no markdown marks, cut with an ellipsis', () => {
    expect(threadExcerpt('**Fix** the\n`build`')).toBe('Fix the build');
    expect(threadExcerpt('a'.repeat(100), 10)).toBe(`${'a'.repeat(9)}…`);
  });
});

describe('sendErrorKey', () => {
  test('the thread limit has its own copy; anything else is a plain failure', () => {
    expect(sendErrorKey(new ApiError('busy', { status: 429, code: 'bot_thread_limit' }))).toBe('bots.chat.threadLimit');
    expect(sendErrorKey(new ApiError('conflict', { status: 409, code: 'message_id_conflict' }))).toBe('bots.chat.sendFailed');
    expect(sendErrorKey(new Error('offline'))).toBe('bots.chat.sendFailed');
  });
});

describe('threadWorkSessions', () => {
  test("a thread's worker wins; else its newest Agent reply's session; a person-only thread has none", () => {
    const a = message({ message_id: 'a' });
    const a1 = message({ message_id: 'a1', thread_root_id: 'a', author: 'agent', source: 'auto', session_id: 'old' });
    const b = message({ message_id: 'b' });
    const b1 = message({ message_id: 'b1', thread_root_id: 'b', author: 'agent', source: 'cli', session_id: 'sb1' });
    const b2 = message({ message_id: 'b2', thread_root_id: 'b', author: 'agent', source: 'cli', session_id: 'sb2' });
    const c = message({ message_id: 'c' });
    const workers = [{ run_id: 'run', session_id: 'sa', thread_root_id: 'a', status: 'running' as const, created_at: '' }];
    const sessions = threadWorkSessions({ workers }, agentChatThreads([a, a1, b, b1, b2, c]));
    expect(Object.fromEntries(sessions)).toEqual({ a: 'sa', b: 'sb2' });
    const rows = agentChatRows(agentChatThreads([a, a1, c]), new Set(), new Set(), sessions);
    expect(rows.filter((row) => row.kind === 'footer').map((row) => row.kind === 'footer' && row.workSessionId)).toEqual(['sa', null]);
  });
});

describe('earlierChatSessionIds', () => {
  test("the chat's pre-thread session, then older ones; a worker's session is not history", () => {
    const worker = { run_id: 'run', session_id: 'w1', thread_root_id: 'r', status: 'done' as const, created_at: '' };
    expect(earlierChatSessionIds({ session_id: 'legacy', previous_session_ids: ['g1', 'legacy'], workers: [worker] })).toEqual(['legacy', 'g1']);
    expect(earlierChatSessionIds({ session_id: 'w1', previous_session_ids: [], workers: [worker] })).toEqual([]);
    expect(earlierChatSessionIds({ session_id: '', previous_session_ids: [], workers: [] })).toEqual([]);
  });
});

describe('noticePlainText', () => {
  test('drops markdown marks as web does', () => {
    expect(noticePlainText('**Researcher** could not start: `insufficient_credits`. [Billing](https://x.test)')).toBe(
      'Researcher could not start: insufficient_credits. Billing'
    );
    expect(noticePlainText('> _Send it again._')).toBe('Send it again.');
  });
});
