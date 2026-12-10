import { describe, expect, test } from 'bun:test';

import { askMarker, turnOutcome } from './ask-turn';

const user = (text: string) => ({ info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text }] });
const agent = (text: string, completed = true) => ({
  info: { role: 'assistant', time: { created: 2, ...(completed ? { completed: 3 } : {}) } },
  parts: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text }, { type: 'text', text: 'note', synthetic: true }],
});

describe('askMarker', () => {
  test('one line, carries the id', () => {
    expect(askMarker(42)).toBe('kortix-ask:42');
  });
});

describe('turnOutcome', () => {
  const m = askMarker(7);

  test('not sent yet: the message with the marker is not in the transcript', () => {
    expect(turnOutcome([user('other'), agent('hi')], m, false)).toEqual({ sent: false, done: false, reply: null });
  });

  test('running: an answer after the marker but the session is still busy', () => {
    expect(turnOutcome([user(`ask\n${m}`), agent('half', false)], m, true)).toEqual({ sent: true, done: false, reply: 'half' });
  });

  test('done: idle and a completed answer after the marker; the last text wins', () => {
    const msgs = [user('old'), agent('old reply'), user(`ask\n${m}`), agent('working on it'), agent('Done: the title says Hello')];
    expect(turnOutcome(msgs, m, false)).toEqual({ sent: true, done: true, reply: 'Done: the title says Hello' });
  });

  test('not done while the last answer is unfinished, even when idle', () => {
    expect(turnOutcome([user(m), agent('x', false)], m, false).done).toBe(false);
  });

  test('a later person message ends the reply window', () => {
    const msgs = [user(m), agent('first'), user('next question'), agent('second')];
    expect(turnOutcome(msgs, m, false).reply).toBe('first');
  });

  test('tolerates odd shapes', () => {
    expect(turnOutcome([{}, { info: null, parts: null }] as never, m, false)).toEqual({ sent: false, done: false, reply: null });
  });
});
