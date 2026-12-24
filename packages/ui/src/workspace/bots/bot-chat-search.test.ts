import { describe, expect, test } from 'bun:test';
import type { BotMessage } from '@kortix/sdk';

import { chatHits } from './bot-chat-search';
import { withReply } from './bot-conversation-items';

const message = (id: string, author: BotMessage['author'], text: string, source: BotMessage['source'] = 'person') =>
  ({ message_id: id, author, text, source, created_at: '2026-01-01T00:00:00Z' }) as BotMessage;

describe('chatHits', () => {
  test('newest first, with the words around the match and without markup', () => {
    const hits = chatHits([message('a', 'person', 'Close the March books'), message('b', 'agent', 'The **March** books are closed.', 'agent' as never)], 'march');
    expect(hits.map((hit) => hit.id)).toEqual(['b', 'a']);
    expect(hits[0]).toMatchObject({ before: 'The ', match: 'March', after: ' books are closed.' });
  });

  test('a long message starts near the match, at a word', () => {
    const [hit] = chatHits([message('a', 'person', `${'filler words here '.repeat(20)}invoice is late`)], 'invoice');
    expect(hit!.before.startsWith('… ')).toBe(true);
    expect(hit!.before.length).toBeLessThan(40);
    expect(hit!.match).toBe('invoice');
  });

  test('a match only in the quoted message, or in a notice, is no row', () => {
    expect(chatHits([message('a', 'person', withReply('the invoice', 'yes please'))], 'invoice')).toEqual([]);
    expect(chatHits([message('a', 'agent', 'invoice', 'notice')], 'invoice')).toEqual([]);
  });
});
