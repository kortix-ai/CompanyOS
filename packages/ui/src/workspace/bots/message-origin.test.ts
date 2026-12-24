import type { BotMessage } from '@kortix/sdk';
import { expect, test } from 'bun:test';

import { dmItem } from './bot-conversation-dm';
import { originsOnce, runPartCorners, type ConversationItem } from './bot-conversation-items';

const post = (key: string, origin?: BotMessage['origin']): ConversationItem => ({ kind: 'bot', key, text: 'Done.', at: '2026-01-01T10:00:00.000Z', streaming: false, post: 'stored', ...(origin ? { origin } : {}) });
const task = (id: string) => ({ kind: 'task' as const, id, label: `Task ${id}` });
const shown = (items: readonly ConversationItem[]) => items.map((item) => (item.kind === 'bot' ? (item.origin?.id ?? null) : null));

test('a stored message carries its origin to its row; an answer to the person carries none', () => {
  const message = { message_id: 'm1', author: 'agent', text: 'Done.', files: [], source: 'cli', created_at: '2026-01-01T10:00:00.000Z' } as unknown as BotMessage;
  expect(dmItem({ ...message, origin: task('a') })).toMatchObject({ origin: task('a') });
  expect('origin' in dmItem({ ...message, origin: null })).toBe(false);
});

test('messages in a row from one origin name it once; another origin, or an answer between, names it again', () => {
  expect(shown(originsOnce([post('1', task('a')), post('2', task('a')), post('3', task('b')), post('4'), post('5', task('b'))]))).toEqual(['a', null, 'b', null, 'b']);
});

test('a bubble under an origin starts a new stack', () => {
  const [first, second] = runPartCorners([post('1'), post('2', task('a'))], 'start');
  expect(second).toEqual(first!);
});
