/**
 * Bot runs (flag `kortix_bot`): one row per session a Bot owns. The chat
 * session is recorded by `ensureBotChat`; a child the Bot starts with the
 * `agent` tool is recorded here when session create sees that its parent is
 * a Bot session (`recordBotChildRun`), and settles when its turn ends
 * (`finishBotRun`, called by `subagent-notice.ts`). Session create and the
 * subagent notice import this file, so it imports no session-lifecycle code
 * (connectors.ts reads only the database and the binding resolver).
 */
import { botChats, botRuns, bots } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { logger } from '../../../lib/logger';
import { applyBotConnectorLimit, normalizeBlockedConnectors } from './connectors';

export interface BotSessionOwner {
  botId: string;
  /** The person the session works for; null for a schedule. */
  userId: string | null;
  /** The channel of the run; null for a private chat. */
  spaceId: string | null;
}

/** The Bot that owns `sessionId`: a recorded run, or a chat's current session. Null for any other session. */
export async function botOwnerOfSession(sessionId: string): Promise<BotSessionOwner | null> {
  const [run] = await db
    .select({ botId: botRuns.botId, userId: botRuns.requestedByUserId, spaceId: botRuns.spaceId })
    .from(botRuns)
    .where(eq(botRuns.sessionId, sessionId))
    .limit(1);
  if (run) return run;
  const [chat] = await db
    .select({ botId: botChats.botId, userId: botChats.userId })
    .from(botChats)
    .where(eq(botChats.currentSessionId, sessionId))
    .limit(1);
  return chat ? { ...chat, spaceId: null } : null;
}

/**
 * A new session was created with `parentSessionId` as its parent. When the
 * parent is a Bot session, record the child as a `child` run of that Bot and
 * put the Bot's apps list on it (connectors.ts), before the create returns.
 * Best effort: a failure is logged and never fails the create.
 */
export async function recordBotChildRun(input: { sessionId: string; parentSessionId: string | null; title: string | null }): Promise<void> {
  if (!input.parentSessionId) return;
  try {
    const owner = await botOwnerOfSession(input.parentSessionId);
    if (!owner) return;
    await db
      .insert(botRuns)
      .values({
        botId: owner.botId,
        sessionId: input.sessionId,
        parentSessionId: input.parentSessionId,
        trigger: 'child',
        requestedByUserId: owner.userId,
        spaceId: owner.spaceId,
        title: (input.title ?? '').slice(0, 200),
      })
      .onConflictDoNothing({ target: botRuns.sessionId });
    const [bot] = await db.select({ projectId: bots.projectId, blocked: bots.blockedConnectors }).from(bots).where(eq(bots.botId, owner.botId)).limit(1);
    const blocked = normalizeBlockedConnectors(bot?.blocked);
    if (bot && blocked.length > 0) await applyBotConnectorLimit({ projectId: bot.projectId, sessionId: input.sessionId, blocked });
  } catch (error) {
    logger.warn('[bots] child run not recorded', { session_id: input.sessionId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** Settle the running run of `sessionId`. A run already settled keeps its first result. Best effort. */
export async function finishBotRun(sessionId: string, status: 'done' | 'failed'): Promise<void> {
  try {
    await db
      .update(botRuns)
      .set({ status, finishedAt: new Date() })
      .where(and(eq(botRuns.sessionId, sessionId), eq(botRuns.status, 'running')));
  } catch (error) {
    logger.warn('[bots] run not settled', { session_id: sessionId, error: error instanceof Error ? error.message : String(error) });
  }
}
