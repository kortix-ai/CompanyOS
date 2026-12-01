import { parseNoticeBatch, parseSubagentNotice, toolKind, type SessionLogMessage, type ToolCallBlock } from '@kortix/sdk';
import { parsePeerMessagePrompt } from '@kortix/shared';

import { stripKortixSystemTags } from '../../internal/lib/utils/kortix-system-tags';
import { parseReplyContexts, serializeReplyContext, stripReplyContexts } from '../../session/thread/reply-context';

/**
 * The Bot chat as a conversation: what the person typed and what the Bot
 * said, nothing else. The session behind it keeps every step; this view reads
 * the same session log (`kortix.session/2`) and drops the work.
 *
 *   person  a prompt the person typed
 *   bot     the Bot's text between two results: one markdown block
 *   result  the files, pages and links the Bot showed on purpose (`show`)
 *   failed  a reply that ended in an error before it said anything
 */
export type ConversationItem =
  | { kind: 'person'; key: string; text: string; at: string }
  | { kind: 'bot'; key: string; text: string; at: string; streaming: boolean }
  | { kind: 'result'; key: string; calls: ToolCallBlock[]; at: string }
  | { kind: 'failed'; key: string; at: string };

/** How the API answers a Bot inbox item into its session (`inboxAnswerText`, apps/api lib/bots/service.ts). */
const INBOX_ANSWER_PREFIX = 'Inbox answer for ';

/** Origins of a prompt the platform wrote, not the person (`SessionLogMessage.origin`). */
const PLATFORM_ORIGINS = new Set<SessionLogMessage['origin']>(['subagent', 'notification']);

/**
 * The text a person typed in a user message, or null when the message is not
 * the person's: a notice the platform delivered (a child-session report, a
 * batch of them, a peer message, an inbox answer) or harness context
 * (`synthetic` text, `<kortix_system>` blocks).
 */
export function personText(message: SessionLogMessage): string | null {
  if (message.role !== 'user' || message.kind !== 'turn' || message.hidden_reason) return null;
  if (message.origin && PLATFORM_ORIGINS.has(message.origin)) return null;
  const raw = message.blocks.flatMap((block) => (block.type === 'text' && !block.synthetic ? [block.text] : [])).join('\n');
  if (parseSubagentNotice(raw) || (parseNoticeBatch(raw)?.length ?? 0) > 0 || parsePeerMessagePrompt(raw)) return null;
  const text = stripKortixSystemTags(raw).trim();
  if (!text || text.startsWith(INBOX_ANSWER_PREFIX)) return null;
  return text;
}

/**
 * A message time the UI can always format. Optimistic and streaming messages
 * can carry an empty or unparsable time; those read as now.
 */
export function messageTime(...candidates: ReadonlyArray<string | number | null | undefined>): string {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'string') {
      if (Number.isFinite(Date.parse(value))) return value;
      continue;
    }
    const ms = value < 1e12 ? value * 1000 : value;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/** A finished turn shorter than this reads as one quick task: only its outcome shows. */
export const QUICK_TURN_MS = 60_000;

/**
 * Where a quick task's outcome starts. A finished turn that ran under
 * `QUICK_TURN_MS`, called a tool, and said something after its last tool
 * call shows only what it said after that call: "I'll set a reminder"
 * before the call is preamble. Longer turns keep their updates. Returns the
 * first block index to show (0 = show everything).
 */
export function quickPreambleEnd(message: SessionLogMessage): number {
  if (message.role !== 'assistant' || message.status === 'streaming') return 0;
  const start = Date.parse(message.created_at);
  const end = Date.parse(message.completed_at ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start >= QUICK_TURN_MS) return 0;
  const blocks = message.blocks;
  const lastCall = blocks.findLastIndex((block) => block.type === 'tool_call' && toolKind(block.name) !== 'show');
  if (lastCall < 0) return 0;
  const saysAfter = blocks.some((block, i) => i > lastCall && block.type === 'text' && !block.synthetic && block.text.trim() !== '');
  return saysAfter ? lastCall + 1 : 0;
}

/**
 * The conversation a session log thread reads as. Hidden: tool calls and
 * their results, reasoning, step and harness blocks, compactions, context and
 * system messages, retracted or failed attempts, and every prompt
 * `personText` refuses. Consecutive `show` calls of one message are one
 * result. Pure.
 */
export function conversationItems(messages: readonly SessionLogMessage[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      const text = personText(message);
      if (text)
        items.push({
          kind: 'person',
          key: message.message_id,
          text,
          at: messageTime(message.created_at),
        });
      continue;
    }
    if (message.role !== 'assistant' || message.kind !== 'turn' || message.hidden_reason) continue;
    const at = messageTime(message.completed_at, message.created_at);
    const lastText = message.blocks.findLastIndex((block) => block.type === 'text');
    const skipBefore = quickPreambleEnd(message);
    let said = false;
    let shown: ToolCallBlock[] | null = null;
    // The text blocks of one message, until a result, read as one reply.
    let reply: {
      kind: 'bot';
      key: string;
      text: string;
      at: string;
      streaming: boolean;
    } | null = null;
    message.blocks.forEach((block, index) => {
      if (block.type === 'tool_call' && toolKind(block.name) === 'show' && block.status !== 'error') {
        if (!shown) {
          shown = [];
          items.push({
            kind: 'result',
            key: `${message.message_id}:${block.id}`,
            calls: shown,
            at,
          });
        }
        shown.push(block);
        reply = null;
        said = true;
        return;
      }
      if (block.type !== 'text' || block.synthetic) return;
      if (index < skipBefore) return;
      const text = block.text.trim();
      if (!text) return;
      shown = null;
      said = true;
      const streaming = message.status === 'streaming' && index === lastText;
      if (reply) {
        reply.text = `${reply.text}\n\n${text}`;
        reply.streaming = streaming;
        return;
      }
      reply = {
        kind: 'bot',
        key: `${message.message_id}:${block.id}`,
        text,
        at,
        streaming,
      };
      items.push(reply);
    });
    if (!said && message.status === 'error') items.push({ kind: 'failed', key: `${message.message_id}:failed`, at });
  }
  return items;
}

/** A quiet run of at least this long between two items starts a new time line (ms). */
export const GROUP_GAP_MS = 5 * 60_000;

export type ConversationSide = 'person' | 'bot';

export type ConversationRow =
  | { type: 'time'; key: string; at: string }
  | {
      type: 'group';
      key: string;
      side: ConversationSide;
      items: ConversationItem[];
    };

export const sideOf = (item: ConversationItem): ConversationSide => (item.kind === 'person' ? 'person' : 'bot');

const dayOf = (iso: string) => new Date(messageTime(iso)).toDateString();

/**
 * The items as runs of one side, with a centred time line at the start, after
 * a quiet run of `GROUP_GAP_MS` or more, and where the day changes. A run of
 * one side is one group until the other side speaks or a time line splits
 * it. Pure.
 */
export function conversationRows(items: readonly ConversationItem[]): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let prev: ConversationItem | undefined;
  for (const item of items) {
    const gap = prev ? Date.parse(messageTime(item.at)) - Date.parse(messageTime(prev.at)) : 0;
    if (!prev || gap >= GROUP_GAP_MS || dayOf(item.at) !== dayOf(prev.at)) {
      rows.push({ type: 'time', key: `time:${item.key}`, at: item.at });
    }
    const side = sideOf(item);
    const last = rows[rows.length - 1];
    if (last?.type === 'group' && last.side === side) last.items.push(item);
    else rows.push({ type: 'group', key: item.key, side, items: [item] });
    prev = item;
  }
  return rows;
}

/** The text the person sent last, or null: what "Try again" sends again. Pure. */
export function lastPersonText(items: readonly ConversationItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'person') return item.text;
  }
  return null;
}

// ── Replies ─────────────────────────────────────────────────────────────────
//
// A reply carries the message it answers as a leading `<reply_context>` block,
// the wire format the session page's Reply writes (`reply-context.ts`):
//
//   <reply_context>the replied message, plain text</reply_context>
//   the person's own text
//
// One format for both surfaces: the session page ("View work") draws a Bot
// chat reply as a quote, and the model reads the block as the message it
// answers. The quote is an excerpt, at most `REPLY_EXCERPT_MAX` characters.

/** The longest quote a reply carries (characters); a longer message is cut and ends in "…". */
export const REPLY_EXCERPT_MAX = 400;

/**
 * The quote a reply carries for `text` (plain text, markdown already
 * stripped): trimmed, blank-line runs collapsed, and cut to `max` characters
 * with "…" at the end. Pure.
 */
export function replyExcerpt(text: string, max = REPLY_EXCERPT_MAX): string {
  const plain = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // By code point, so a cut never splits an emoji.
  const chars = Array.from(plain);
  if (chars.length <= max) return plain;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** `text` as a reply to `quote`: the quote's excerpt as a leading `<reply_context>` line. Pure. */
export function withReply(quote: string, text: string): string {
  const excerpt = replyExcerpt(quote);
  if (!excerpt) return text;
  return text ? `${serializeReplyContext(excerpt)}\n${text}` : serializeReplyContext(excerpt);
}

/**
 * A person message split into the message it replies to and the person's own
 * text. No `<reply_context>` block: `quote` is null and `text` is unchanged.
 * More than one block (a message sent from the session page) reads as one
 * quote, the blocks in order. Pure.
 */
export function parseReply(text: string): { quote: string | null; text: string } {
  const { quotes } = parseReplyContexts(text);
  if (quotes.length === 0) return { quote: null, text };
  const quote = quotes.filter(Boolean).join('\n');
  return { quote: quote || null, text: stripReplyContexts(text) };
}

/**
 * The corners of one bubble in a run from the same side: the run's outer
 * corners are round (`rounded-xl`), the joins between bubbles small
 * (`rounded-sm`). A bubble on its own is round all over.
 */
export function bubbleCorners(index: number, count: number): string {
  if (count <= 1) return 'rounded-xl';
  if (index === 0) return 'rounded-t-xl rounded-b-sm';
  if (index === count - 1) return 'rounded-t-sm rounded-b-xl';
  return 'rounded-sm';
}
