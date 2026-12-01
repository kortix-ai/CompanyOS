import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogBlock, type SessionLogMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { bubbleCorners, conversationItems, conversationRows, GROUP_GAP_MS, lastPersonText, messageTime, parseReply, personText, REPLY_EXCERPT_MAX, replyExcerpt, withReply, type ConversationItem } from './bot-conversation-items';

function message(
  id: string,
  role: SessionLogMessage['role'],
  blocks: SessionLogBlock[],
  extra: Partial<SessionLogMessage> = {},
): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: SESSION_LOG_MINOR,
    message_id: id,
    thread_id: 'synthetic',
    seq: 1,
    role,
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:00:30Z',
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
    ...extra,
  };
}

const text = (id: string, value: string, synthetic = false): SessionLogBlock => ({
  type: 'text',
  id,
  text: value,
  ...(synthetic ? { synthetic } : {}),
});

function call(id: string, name: string, status: 'complete' | 'error' = 'complete'): SessionLogBlock {
  return {
    type: 'tool_call',
    id,
    call_id: id,
    name,
    kind: 'other',
    input: {},
    status,
    result: {
      content: [{ type: 'text', text: 'synthetic output' }],
      is_error: status === 'error',
    },
    started_at: '2026-01-01T00:00:01Z',
    ended_at: '2026-01-01T00:00:02Z',
  };
}

const SUBAGENT_NOTICE = [
  'A background subagent you started has finished. This message is from the platform, not from the user.',
  'task_id: child-1',
  'status: completed',
  '',
  '<kortix_system type="session-report" source="subagent">',
  '<session-report>',
  '<session-id>child-1</session-id>',
  '<status>COMPLETE</status>',
  '<project></project>',
  '<prompt>Synthetic task</prompt>',
  '<result>',
  '<task_result>',
  'Synthetic report',
  '</task_result>',
  '</result>',
  '</session-report>',
  '</kortix_system>',
  '',
  'The person has not seen this report: relay what matters.',
].join('\n');

describe('conversationItems', () => {
  test('hides tool calls, reasoning and steps, and keeps the text', () => {
    const items = conversationItems([
      message('q', 'user', [text('t', 'Check the synthetic build')]),
      message(
        'a',
        'assistant',
        [
          { type: 'reasoning', id: 'r', text: 'Synthetic private reasoning' },
          call('c1', 'bash'),
          text('t1', 'The build is green.'),
          call('c2', 'edit'),
        ],
        { reply_to: 'q' },
      ),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['person', 'bot']);
    expect(items[1]).toMatchObject({
      kind: 'bot',
      text: 'The build is green.',
    });
    expect(JSON.stringify(items)).not.toContain('Synthetic private reasoning');
  });

  test('keeps a reply as one markdown block', () => {
    const reply = 'First update.\n\n- one\n- two\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```';
    const items = conversationItems([message('a', 'assistant', [text('t', reply)])]);
    expect(items).toEqual([
      {
        kind: 'bot',
        key: 'a:t',
        text: reply,
        at: '2026-01-01T00:00:30Z',
        streaming: false,
      },
    ]);
  });

  test('joins the text blocks of one message until a result', () => {
    const items = conversationItems([
      message(
        'a',
        'assistant',
        [text('t1', 'Looking.'), call('c', 'bash'), text('t2', 'Found it.'), call('s', 'show'), text('t3', 'Here it is.')],
        {
          completed_at: '2026-01-01T00:05:00Z',
        },
      ),
    ]);
    expect(items.map((item) => (item.kind === 'bot' ? item.text : item.kind))).toEqual(['Looking.\n\nFound it.', 'result', 'Here it is.']);
  });

  test('a streaming reply is one block that streams', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', 'One.'), call('c', 'bash'), text('t2', 'Two')], { status: 'streaming', completed_at: null }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'bot',
      key: 'a:t1',
      text: 'One.\n\nTwo',
      streaming: true,
    });
  });

  test('hides platform notices, inbox answers and harness context', () => {
    const items = conversationItems([
      message('n1', 'user', [text('t', SUBAGENT_NOTICE, true)]),
      message('n2', 'user', [text('t', `${SUBAGENT_NOTICE}\n\n${SUBAGENT_NOTICE}`)]),
      message('n3', 'user', [text('t', 'Inbox answer for Ship it?: yes')]),
      message('n4', 'user', [text('t', '<kortix_system type="context">synthetic</kortix_system>')]),
      message('n5', 'user', [text('t', 'Synthetic reminder', true)]),
      message('n6', 'user', [text('t', 'Synthetic note')], {
        origin: 'notification',
      }),
      message('ctx', 'user', [text('t', 'Synthetic context')], {
        kind: 'context',
      }),
      message('sys', 'system', [text('t', 'Synthetic system prompt')]),
      message('q', 'user', [text('t', 'What changed today?')]),
    ]);
    expect(items).toEqual([
      {
        kind: 'person',
        key: 'q',
        text: 'What changed today?',
        at: '2026-01-01T00:00:00Z',
      },
    ]);
  });

  test('keeps the words a person typed around a context block', () => {
    expect(personText(message('q', 'user', [text('t', '<kortix_system type="context">x</kortix_system>\nShip it')]))).toBe('Ship it');
  });

  test('shows the files the bot showed as one result', () => {
    const items = conversationItems([
      message('a', 'assistant', [
        call('c1', 'bash'),
        call('s1', 'show'),
        call('s2', 'show'),
        call('s3', 'show', 'error'),
        text('t', 'The report is ready.'),
      ]),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['result', 'bot']);
    expect(items[0]?.kind === 'result' && items[0].calls.map((c) => c.id)).toEqual(['s1', 's2']);
  });

  test('skips retracted attempts and marks a reply that failed in silence', () => {
    const items = conversationItems([
      message('a1', 'assistant', [text('t', 'Synthetic first try')], {
        hidden_reason: 'failed_attempt',
      }),
      message('a2', 'assistant', [call('c', 'bash')], {
        status: 'error',
        error: { code: 'x', message: 'Synthetic failure' },
      }),
    ]);
    expect(items).toEqual([{ kind: 'failed', key: 'a2:failed', at: '2026-01-01T00:00:30Z' }]);
  });
});

describe('messageTime', () => {
  test('keeps a valid ISO time', () => {
    expect(messageTime('2026-12-01T19:16:30.312Z')).toBe('2026-12-01T19:16:30.312Z');
  });
  test('falls through empty and invalid values to the next candidate', () => {
    expect(messageTime(null, '', 'not a date', '2026-12-01T10:00:00.000Z')).toBe('2026-12-01T10:00:00.000Z');
  });
  test('reads epoch seconds and milliseconds', () => {
    expect(messageTime(1796238000)).toBe(new Date(1796238000 * 1000).toISOString());
    expect(messageTime(1796238000000)).toBe(new Date(1796238000000).toISOString());
  });
  test('falls back to now when nothing parses', () => {
    expect(Number.isFinite(Date.parse(messageTime(undefined, '')))).toBe(true);
  });
});

describe('quick task preamble', () => {
  const bubbles = (items: ReturnType<typeof conversationItems>) =>
    items.flatMap((item) => (item.kind === 'bot' ? item.text.split('\n\n') : []));

  test('a quick finished task shows only what it said after its last tool call', () => {
    const items = conversationItems([
      message('a', 'assistant', [
        text('t1', "I'll set a reminder for 30 seconds."),
        call('c', 'bash'),
        text('t2', 'Done. Coffee reminder at 12:52.'),
      ]),
    ]);
    expect(bubbles(items)).toEqual(['Done. Coffee reminder at 12:52.']);
  });

  test('a long turn keeps its updates', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', 'On it.'), call('c', 'bash'), text('t2', 'Here it is.')], {
        completed_at: '2026-01-01T00:05:00Z',
      }),
    ]);
    expect(bubbles(items)).toEqual(['On it.', 'Here it is.']);
  });

  test('a streaming turn keeps its preamble until it finishes', () => {
    const items = conversationItems([
      message('a', 'assistant', [text('t1', "I'll check."), call('c', 'bash'), text('t2', 'Found it.')], {
        status: 'streaming',
        completed_at: null,
      }),
    ]);
    expect(bubbles(items)).toEqual(["I'll check.", 'Found it.']);
  });

  test('a quick turn that says nothing after its last call keeps what it said', () => {
    const items = conversationItems([message('a', 'assistant', [text('t1', 'Done.'), call('c', 'bash')])]);
    expect(bubbles(items)).toEqual(['Done.']);
  });
});

describe('conversationRows', () => {
  const person = (key: string, at: string): ConversationItem => ({
    kind: 'person',
    key,
    text: key,
    at,
  });
  const bot = (key: string, at: string): ConversationItem => ({
    kind: 'bot',
    key,
    text: key,
    at,
    streaming: false,
  });
  const shape = (rows: ReturnType<typeof conversationRows>) =>
    rows.map((row) => (row.type === 'time' ? 'time' : `${row.side}:${row.items.map((item) => item.key).join(',')}`));

  test('opens with a time line and groups a run of one side', () => {
    const rows = conversationRows([
      person('p1', '2026-12-02T10:00:00Z'),
      person('p2', '2026-12-02T10:00:10Z'),
      bot('b1', '2026-12-02T10:01:00Z'),
      bot('b2', '2026-12-02T10:02:00Z'),
      person('p3', '2026-12-02T10:03:00Z'),
      bot('b3', '2026-12-02T10:04:00Z'),
    ]);
    expect(shape(rows)).toEqual(['time', 'person:p1,p2', 'bot:b1,b2', 'person:p3', 'bot:b3']);
  });

  test('a quiet gap of five minutes or more draws a time line and splits the run', () => {
    const start = Date.parse('2026-12-02T10:00:00Z');
    const at = (ms: number) => new Date(start + ms).toISOString();
    const rows = conversationRows([bot('b1', at(0)), bot('b2', at(GROUP_GAP_MS - 1)), bot('b3', at(2 * GROUP_GAP_MS - 1))]);
    expect(shape(rows)).toEqual(['time', 'bot:b1,b2', 'time', 'bot:b3']);
  });

  test('a new day draws a time line even after a short gap', () => {
    const rows = conversationRows([person('p0', '2026-11-30T23:59:00'), person('p1', '2026-12-01T00:01:00')]);
    expect(shape(rows)).toEqual(['time', 'person:p0', 'time', 'person:p1']);
  });

  test('an empty chat has no rows', () => {
    expect(conversationRows([])).toEqual([]);
  });
});

describe('lastPersonText', () => {
  test('finds the last thing the person sent', () => {
    const items: ConversationItem[] = [
      { kind: 'person', key: 'p1', text: 'First', at: '2026-01-01T00:00:00Z' },
      { kind: 'person', key: 'p2', text: 'Second', at: '2026-01-01T00:00:01Z' },
      { kind: 'failed', key: 'f', at: '2026-01-01T00:00:02Z' },
    ];
    expect(lastPersonText(items)).toBe('Second');
    expect(lastPersonText([])).toBeNull();
  });
});

describe('replies', () => {
  test('a reply parses into the quote and the person text', () => {
    expect(parseReply('<reply_context>Your flight is at 9.</reply_context>\nMove it to noon')).toEqual({
      quote: 'Your flight is at 9.',
      text: 'Move it to noon',
    });
  });

  test('a message with no reply block is unchanged, whitespace included', () => {
    const plain = '  just a message\n\nwith lines  ';
    expect(parseReply(plain)).toEqual({ quote: null, text: plain });
  });

  test('a multi-line quote keeps its lines', () => {
    const sent = withReply('First line\nSecond line', 'Thanks');
    expect(sent).toBe('<reply_context>First line\nSecond line</reply_context>\nThanks');
    expect(parseReply(sent)).toEqual({ quote: 'First line\nSecond line', text: 'Thanks' });
  });

  test('a long quote is cut to the excerpt limit and ends in an ellipsis', () => {
    const excerpt = replyExcerpt('a'.repeat(REPLY_EXCERPT_MAX + 50));
    expect(Array.from(excerpt)).toHaveLength(REPLY_EXCERPT_MAX);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(parseReply(withReply('a'.repeat(1000), 'ok')).quote).toBe(excerpt);
  });

  test('a quote at the limit is not cut, and the cut never splits an emoji', () => {
    expect(replyExcerpt('b'.repeat(REPLY_EXCERPT_MAX))).toBe('b'.repeat(REPLY_EXCERPT_MAX));
    const emoji = replyExcerpt('😀'.repeat(REPLY_EXCERPT_MAX + 1));
    expect(Array.from(emoji)).toHaveLength(REPLY_EXCERPT_MAX);
    expect(emoji).toBe(`${'😀'.repeat(REPLY_EXCERPT_MAX - 1)}…`);
  });

  test('blank-line runs in a quote collapse; a blank quote sends the text alone', () => {
    expect(replyExcerpt('  one\n\n\n\ntwo  ')).toBe('one\n\ntwo');
    expect(withReply('   ', 'hello')).toBe('hello');
  });

  test('a closing tag inside the quote survives the round trip', () => {
    const sent = withReply('see </reply_context> here', 'ok');
    expect(parseReply(sent)).toEqual({ quote: 'see </reply_context> here', text: 'ok' });
  });

  test('a reply reaches the conversation as the full person text', () => {
    const sent = withReply('Done.', 'Next one');
    const items = conversationItems([message('u', 'user', [text('t', sent)])]);
    expect(items).toMatchObject([{ kind: 'person', text: sent }]);
  });
});

describe('bubbleCorners', () => {
  test('a bubble on its own is round all over', () => {
    expect(bubbleCorners(0, 1)).toBe('rounded-xl');
  });
  test('a run keeps its outer corners round and its joins small', () => {
    expect([0, 1, 2].map((i) => bubbleCorners(i, 3))).toEqual([
      'rounded-t-xl rounded-b-sm',
      'rounded-sm',
      'rounded-t-sm rounded-b-xl',
    ]);
    expect([0, 1].map((i) => bubbleCorners(i, 2))).toEqual(['rounded-t-xl rounded-b-sm', 'rounded-t-sm rounded-b-xl']);
  });
});
