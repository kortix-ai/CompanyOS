import type { BotMessage, BotRun } from '@kortix/sdk';

import { parseSessionLink } from '../../markdown/session-link';

/** A session a reply draws on: the line over the reply lists it. */
export interface ReplySession {
  sessionId: string;
  /** The words of its link, so the list and the reply say one name; else the name the Agent gave the work. Null: the session's own title. */
  title: string | null;
}

/** One session needs no list: "View work" and its own link open it. */
export const REPLY_SESSIONS_MIN = 2;

const MARKDOWN_LINK = /\[([^\]\n]*)\]\(([^)\s]+)\)|(https?:\/\/[^\s)>\]]+)/g;

/**
 * The sessions behind each Agent post, by message id: the ones its text links
 * to, in order, then the ones its own session started for this ask that ended
 * before the post. A session that an earlier post of the same answer listed
 * is not listed again. Only posts with `REPLY_SESSIONS_MIN` or more. Pure.
 */
export function replySessions(messages: readonly BotMessage[], runs: readonly BotRun[]): Map<string, ReplySession[]> {
  const out = new Map<string, ReplySession[]>();
  const titles = new Map(runs.map((run) => [run.session_id.toLowerCase(), run.title.trim()]));
  const children = runs.filter((run) => run.trigger === 'child' && run.parent_session_id && run.finished_at);
  /** Per thread: when its last ask came, and what its answer has listed since. */
  const asks = new Map<string, { at: number; listed: Set<string> }>();
  for (const message of messages) {
    const thread = message.thread_root_id ?? message.message_id;
    const at = Date.parse(message.created_at);
    if (message.author === 'person') {
      if (message.source !== 'notice') asks.set(thread, { at, listed: new Set() });
      continue;
    }
    const ask = asks.get(thread) ?? { at, listed: new Set<string>() };
    const found = new Map<string, ReplySession>();
    const add = (id: string, words: string | null) => {
      const sessionId = id.toLowerCase();
      if (sessionId === message.session_id?.toLowerCase() || ask.listed.has(sessionId) || found.has(sessionId)) return;
      found.set(sessionId, { sessionId, title: words || titles.get(sessionId) || null });
    };
    for (const [, words, href, bare] of message.text.matchAll(MARKDOWN_LINK)) {
      const session = parseSessionLink(href ?? bare ?? '');
      if (session) add(session.sessionId, words?.trim() || null);
    }
    for (const run of children) {
      if (run.parent_session_id !== message.session_id) continue;
      const ended = Date.parse(run.finished_at!);
      if (Date.parse(run.created_at) >= ask.at && ended <= at) add(run.session_id, null);
    }
    if (found.size < REPLY_SESSIONS_MIN) continue;
    for (const id of found.keys()) ask.listed.add(id);
    out.set(message.message_id, [...found.values()]);
  }
  return out;
}
