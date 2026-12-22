import type { NeedsYouItem, SessionAsk } from '@kortix/sdk';

/** One session whose question, tool permission or connector approval is answered at the end of the Agent's chat. */
export interface BotSessionAsk {
  sessionId: string;
  /** The thread it works for; null for a session that is no thread worker (a background task, an older chat). */
  root: string | null;
  item: NeedsYouItem;
}

export interface BotAskPlan {
  /** The thread workers first, then the other sessions, each once. */
  sessions: BotSessionAsk[];
  /** Access an agent or a person asked for. It needs no session on screen: the asks API decides it. */
  access: SessionAsk[];
  /** Work that needs its own page: a review, a change request, a goal, an access request no session carries. */
  pages: NeedsYouItem[];
  /** Access items the asks list does not hold yet: it is older than the feed, or the ask was just decided. */
  missing: string[];
}

/** Sort what waits on the person for one Agent by where it is answered. Pure. */
export function botAskPlan(input: {
  botId: string;
  items: readonly NeedsYouItem[];
  /** The open asks the viewer may decide; undefined while they load. */
  asks: readonly SessionAsk[] | undefined;
  /** Worker session id → its thread. */
  roots: ReadonlyMap<string, string>;
  /** A session whose asks the chat draws already. */
  drawnSessionId?: string | null;
}): BotAskPlan {
  const askByItem = new Map((input.asks ?? []).map((ask) => [`ask:${ask.id}`, ask]));
  const sessions = new Map<string, BotSessionAsk>();
  const plan: BotAskPlan = { sessions: [], access: [], pages: [], missing: [] };
  for (const item of input.items) {
    // A ready task is no ask: its own card says it.
    if (item.bot_id !== input.botId || item.kind === 'task_ready') continue;
    if (item.kind === 'access' || (item.kind === 'grant' && item.session_id)) {
      const ask = askByItem.get(item.id);
      if (!ask) plan.missing.push(item.id);
      else if (!input.drawnSessionId || (ask.session_id !== input.drawnSessionId && ask.surface_session_id !== input.drawnSessionId)) plan.access.push(ask);
    } else if (item.session_id && (item.kind === 'question' || item.kind === 'permission' || item.kind === 'approval')) {
      if (item.session_id !== input.drawnSessionId && !sessions.has(item.session_id)) {
        sessions.set(item.session_id, { sessionId: item.session_id, root: input.roots.get(item.session_id) ?? null, item });
      }
    } else plan.pages.push(item);
  }
  const all = [...sessions.values()];
  plan.sessions = [...all.filter((ask) => ask.root), ...all.filter((ask) => !ask.root)];
  return plan;
}
