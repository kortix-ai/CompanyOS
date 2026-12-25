import { expect, test } from 'bun:test';
import type { NeedsYouItem } from '@kortix/sdk';
import { afterAnswer, reviewQueue } from './review-queue';

const ask = (id: string, bot: string | null, agent: string | null = bot) => ({ id, bot_id: bot, agent_name: agent }) as NeedsYouItem;
const feed = [ask('review:a', 'writer'), ask('cr:1', 'writer'), ask('call:b', 'writer'), ask('review:c', 'editor'), ask('review:d', 'writer')];

test('the queue holds what this dialog can open, from the same agent', () => {
  expect(reviewQueue(feed, 'a', 'writer')).toEqual(['a', 'call:b', 'd']);
  expect(reviewQueue(feed, 'c', null)).toEqual(['c']);
  // An answered item is no longer in the feed; its agent still names the queue.
  expect(reviewQueue(feed, 'gone', 'writer')).toEqual(['a', 'call:b', 'd']);
});

test('after an answer the next one opens, then the first left, then none', () => {
  expect(afterAnswer(['a', 'b', 'c'], 'b')).toBe('c');
  expect(afterAnswer(['a', 'b'], 'b')).toBe('a');
  expect(afterAnswer(['a'], 'a')).toBeNull();
  expect(afterAnswer(['a', 'b'], 'gone')).toBe('a');
});
