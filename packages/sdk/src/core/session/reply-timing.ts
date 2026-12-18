import { reportPromptTiming, type PromptTimingReport } from '../rest/projects-client/prompt-timings';
import type { SessionLogMessage } from '../session-log/types';

/**
 * Time to first output as the person sees it: from Send to the reply's first
 * content on screen. A host notes each send once its prompt POST answers
 * (`startReplyTiming`), and the session view hands every transcript change to
 * `observeReplyTiming`. When the prompt's reply shows its first text,
 * reasoning, tool call or attachment, the steps go to the API once
 * (`reportPromptTiming`), which adds them to the prompt's speed record.
 * A running session can show the whole reply before the POST answers: a host
 * that holds the session over its POST (`holdReplyTiming`) keeps when each
 * reply first showed, and the report, sent at the answer, starts from then.
 *
 * The notes live at module level, so a send from one screen (a new session from
 * the home composer) is timed by the session screen it navigates to. A prompt
 * whose reply does not show within 10 minutes is dropped. Reporting never
 * throws.
 */

/**
 * A send to time, noted once the server holds the prompt. Name the prompt by
 * `messageId` (the id the prompt POST answered), or `first` for a prompt sent
 * with the session create. A start that names neither is ignored.
 */
export interface ReplyTimingStart {
  projectId: string;
  sessionId: string;
  messageId?: string;
  first?: boolean;
  /** When the person pressed Send, in ms on this client's clock. */
  enterAtMs: number;
  /** When the prompt request left. Omit when this client did not send it. */
  requestAtMs?: number;
  /** When the prompt request was answered. Default: now, when `requestAtMs` is given. */
  answeredAtMs?: number;
  /**
   * The session's transcript at Send, when the host has it. Replies already in
   * it are never this prompt's. Without it, the first look after Send counts.
   */
  messages?: readonly SessionLogMessage[];
}

/** @internal The timer behind `startReplyTiming` / `observeReplyTiming`, with its clock and transport injectable. */
export interface ReplyTimer {
  hold(sessionId: string, messages: readonly SessionLogMessage[] | undefined): () => void;
  start(input: ReplyTimingStart): void;
  observe(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void;
}

/** A send whose reply has not shown within this long is dropped. */
const REPLY_TIMING_TTL_MS = 10 * 60_000;

interface PendingReply {
  projectId: string;
  sessionId: string;
  /** Null: the session's first prompt. */
  messageId: string | null;
  enterAtMs: number;
  requestAtMs?: number;
  answeredAtMs?: number;
  /** Assistant messages that showed content before this send. */
  before?: Set<string>;
  /** Only the transcript's pairing names the reply: a reply nothing paired showed while the POST was open. */
  pairedOnly?: boolean;
}

/** The message shows something the person can see. */
function showsContent(message: SessionLogMessage): boolean {
  return message.blocks.some((block) => {
    if (block.type === 'text' || block.type === 'reasoning') return block.text.trim().length > 0;
    return block.type === 'tool_call' || block.type === 'attachment';
  });
}

/** Assistant messages of the transcript that show content. */
function shownReplies(messages: readonly SessionLogMessage[] | undefined): SessionLogMessage[] {
  return (messages ?? []).filter((message) => message.role === 'assistant' && showsContent(message));
}

/** Replies no other send took. */
function freeReplies(replies: readonly SessionLogMessage[], taken: ReadonlySet<string>): SessionLogMessage[] {
  return replies.filter((message) => !taken.has(message.message_id));
}

/** The reply the transcript pairs with prompt `id`: one that names the prompt or comes after its message. */
function pairedReply(
  id: string,
  messages: readonly SessionLogMessage[],
  free: readonly SessionLogMessage[],
): SessionLogMessage | undefined {
  const prompt = messages.find((message) => message.role === 'user' && message.message_id === id);
  return free.find((message) => message.reply_to === id || (prompt !== undefined && message.seq > prompt.seq));
}

/**
 * The prompt's reply, among replies no other send took: the paired one; for
 * the first prompt, the first reply. The drain may re-mint a prompt's id, so
 * its echo and reply carry an id this client never saw: then the prompt takes
 * the first reply that showed after its Send. Sends are matched oldest first,
 * so queued prompts take their replies in order.
 */
function replyOf(
  pending: PendingReply,
  messages: readonly SessionLogMessage[],
  replies: readonly SessionLogMessage[],
  taken: ReadonlySet<string>,
): SessionLogMessage | undefined {
  const id = pending.messageId;
  const free = freeReplies(replies, taken);
  if (id === null) return free[0];
  const paired = pairedReply(id, messages, free);
  if (paired || pending.pairedOnly) return paired;
  return free.find((message) => !pending.before?.has(message.message_id));
}

function reportOf(pending: PendingReply, visibleAtMs: number): PromptTimingReport {
  const report: PromptTimingReport = pending.messageId === null ? { first: true } : { message_id: pending.messageId };
  // A clock that ran backwards gives no step rather than a negative one.
  if (pending.requestAtMs !== undefined && pending.requestAtMs >= pending.enterAtMs) {
    report.client_send_ms = pending.requestAtMs - pending.enterAtMs;
    if (pending.answeredAtMs !== undefined && pending.answeredAtMs >= pending.requestAtMs) {
      report.client_post_ms = pending.answeredAtMs - pending.requestAtMs;
    }
  }
  report.client_visible_ms = Math.max(0, visibleAtMs - pending.enterAtMs);
  return report;
}

/** @internal A timer with its own notes; tests inject the clock and the transport. */
export function createReplyTimer(deps: {
  now?: () => number;
  report?: (projectId: string, sessionId: string, report: PromptTimingReport) => Promise<unknown>;
} = {}): ReplyTimer {
  const now = deps.now ?? (() => Date.now());
  const report = deps.report ?? reportPromptTiming;
  const pending = new Set<PendingReply>();
  // Replies a send already took, so no later send takes them. Cleared when no send waits.
  const taken = new Set<string>();
  // Sessions with a prompt POST open: when each reply first showed, and the latest transcript.
  const held = new Map<string, { holds: number; shownAt: Map<string, number>; messages?: readonly SessionLogMessage[] }>();

  const send = (entry: PendingReply, visibleAtMs: number) => {
    try {
      report(entry.projectId, entry.sessionId, reportOf(entry, visibleAtMs)).catch(() => undefined);
    } catch {
      // A transport that throws before it returns a promise: timing is never worth a crash.
    }
  };

  return {
    hold(sessionId, messages) {
      const hold = held.get(sessionId) ?? { holds: 0, shownAt: new Map<string, number>() };
      // Replies on screen at Send showed before it.
      for (const message of shownReplies(messages)) if (!hold.shownAt.has(message.message_id)) hold.shownAt.set(message.message_id, -Infinity);
      hold.holds += 1;
      held.set(sessionId, hold);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        hold.holds -= 1;
        if (hold.holds === 0) held.delete(sessionId);
      };
    },
    start(input) {
      const messageId = input.first ? null : input.messageId;
      if (messageId === undefined || messageId === '') return;
      const { requestAtMs } = input;
      const entry: PendingReply = {
        projectId: input.projectId,
        sessionId: input.sessionId,
        messageId,
        enterAtMs: input.enterAtMs,
        ...(requestAtMs !== undefined ? { requestAtMs, answeredAtMs: input.answeredAtMs ?? now() } : {}),
        ...(input.messages ? { before: new Set(shownReplies(input.messages).map((message) => message.message_id)) } : {}),
      };
      // A reply that showed while the POST was open: only the transcript's own pairing names it.
      const hold = held.get(input.sessionId);
      if (messageId !== null && hold?.messages) {
        const shownAt = (message: SessionLogMessage) => hold.shownAt.get(message.message_id) ?? -Infinity;
        const free = freeReplies(shownReplies(hold.messages), taken);
        const early = pairedReply(messageId, hold.messages, free);
        if (early && shownAt(early) >= input.enterAtMs) {
          taken.add(early.message_id);
          send(entry, shownAt(early));
          return;
        }
        // An unpaired one may be this prompt's under a re-minted id: guessing would time a later message.
        entry.pairedOnly = free.some((message) => shownAt(message) >= input.enterAtMs);
      }
      pending.add(entry);
    },
    observe(sessionId, messages) {
      // Runs on every transcript change, streaming deltas included.
      if (pending.size === 0 && held.size === 0) return;
      const at = now();
      const replies = shownReplies(messages);
      const hold = held.get(sessionId);
      if (hold && messages) {
        hold.messages = messages;
        for (const message of replies) if (!hold.shownAt.has(message.message_id)) hold.shownAt.set(message.message_id, at);
      }
      for (const entry of pending) {
        if (at - entry.enterAtMs > REPLY_TIMING_TTL_MS) {
          pending.delete(entry);
          continue;
        }
        if (entry.sessionId !== sessionId || !messages) continue;
        entry.before ??= new Set(replies.map((message) => message.message_id));
        const reply = replyOf(entry, messages, replies, taken);
        if (!reply) continue;
        taken.add(reply.message_id);
        pending.delete(entry);
        send(entry, at);
      }
      if (pending.size === 0 && held.size === 0) taken.clear();
    },
  };
}

const replyTimer = createReplyTimer();

/**
 * Hold a session while a timed send's prompt POST is open, so a reply that
 * shows before the POST answers keeps the time it first showed. Call it before
 * the POST with the transcript at Send (replies in it are never this send's);
 * call the returned release once the POST settles, after `startReplyTiming`
 * when the POST accepted the prompt. A refused send just releases: it reports
 * nothing.
 */
export function holdReplyTiming(sessionId: string, messages: readonly SessionLogMessage[] | undefined): () => void {
  return replyTimer.hold(sessionId, messages);
}

/** Note a send whose reply this client times. Call it when the prompt POST answers. */
export function startReplyTiming(input: ReplyTimingStart): void {
  replyTimer.start(input);
}

/** Hand the session's transcript to the timer: call it on every change of the messages the session view renders. */
export function observeReplyTiming(sessionId: string, messages: readonly SessionLogMessage[] | undefined): void {
  replyTimer.observe(sessionId, messages);
}
