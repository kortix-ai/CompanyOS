/**
 * The runs of a Bot chat (v1, flag `kortix_bot`): one `agent_chat_runs` row
 * per session a chat owns. `chat`: the chat's own sessions (one per
 * generation), recorded by the create (`recordAgentChatSessionRun`) before the
 * box boots. `child`: background work a chat session (or one of its child
 * runs) starts with the `agent` tool, recorded when session create sees the
 * server-written spawn edge (`recordAgentChatChildRun`), and settled when its
 * turn ends (`finishAgentChatRun`, from `subagent-notice.ts`) or by the
 * `bot-runs` sweep (`sweepStaleAgentChatRuns`).
 *
 * Only the API writes these rows: a session's metadata, its runtime context or
 * a request body never make a session a Bot session.
 *
 * Session create and the subagent notice import this file, so it imports no
 * session-lifecycle code.
 */
import type { BotRun, BotRunStep } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { agentChatRuns, agentChats } from '@kortix/db/schema';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';

type RunRow = typeof agentChatRuns.$inferSelect;

/** The longest run title. */
const TITLE_MAX = 200;
/** Child runs of the last this-many days count as a Bot's working sessions. */
export const RECENT_RUN_DAYS = 30;

const warn = (what: string, sessionId: string) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { session_id: sessionId, error: error instanceof Error ? error.message : String(error) });
};

/**
 * A run's title from the brief its session was created with: the first
 * sentence (or line), whitespace collapsed, at most 200 characters. Pure.
 */
export function runTitleFromBrief(brief: string | null | undefined): string {
  const flat = (brief ?? '').trim();
  if (!flat) return '';
  const firstLine = flat.split(/\n/, 1)[0] ?? '';
  const sentence = /^(.*?[.!?])(\s|$)/.exec(firstLine)?.[1] ?? firstLine;
  const line = sentence.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

export interface AgentChatOwner {
  chatId: string;
  projectId: string;
  agentName: string;
  /** The person the chat belongs to: every run of it works for them. */
  userId: string;
}

/**
 * The chat that owns `sessionId`: a run of it (chat or child), or the chat's
 * current session. Null for every other session.
 */
export async function agentChatOwnerOfSession(sessionId: string): Promise<AgentChatOwner | null> {
  const [run] = await db
    .select({ chatId: agentChats.chatId, projectId: agentChats.projectId, agentName: agentChats.agentName, userId: agentChats.userId })
    .from(agentChatRuns)
    .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
    .where(eq(agentChatRuns.sessionId, sessionId))
    .limit(1);
  if (run) return run;
  const [chat] = await db
    .select({ chatId: agentChats.chatId, projectId: agentChats.projectId, agentName: agentChats.agentName, userId: agentChats.userId })
    .from(agentChats)
    .where(eq(agentChats.currentSessionId, sessionId))
    .limit(1);
  return chat ?? null;
}

/**
 * A new chat session was created (`ensureAgentChat`). Its `chat` run is
 * recorded in the create, before provisioning starts, so the box that boots
 * already counts as the Bot's (its Drive folder, its children). Best effort:
 * a failure is logged and never fails the create; `ensureAgentChat` writes the
 * same row again.
 */
export async function recordAgentChatSessionRun(input: { chatId: string; sessionId: string; userId: string; title: string }): Promise<void> {
  await db
    .insert(agentChatRuns)
    .values({ chatId: input.chatId, sessionId: input.sessionId, trigger: 'chat', requestedByUserId: input.userId, title: input.title.slice(0, TITLE_MAX) })
    .onConflictDoNothing({ target: agentChatRuns.sessionId })
    .catch(warn('chat run not recorded at create', input.sessionId));
}

/**
 * A new session was created by its parent's own box (the server-written spawn
 * edge: the parent is the caller's session credential). When the parent is a
 * Bot chat session or a child run, record the new session as a `child` run of
 * that chat, before the create returns. Nothing while `kortix_bot` is off.
 * Best effort: a failure is logged and never fails the create.
 */
export async function recordAgentChatChildRun(input: {
  projectMetadata: unknown;
  sessionId: string;
  parentSessionId: string;
  brief: string | null;
}): Promise<void> {
  if (!resolveFeatureFlag(input.projectMetadata, 'kortix_bot')) return;
  try {
    const owner = await agentChatOwnerOfSession(input.parentSessionId);
    if (!owner) return;
    await db
      .insert(agentChatRuns)
      .values({
        chatId: owner.chatId,
        sessionId: input.sessionId,
        parentSessionId: input.parentSessionId,
        trigger: 'child',
        requestedByUserId: owner.userId,
        title: runTitleFromBrief(input.brief),
      })
      .onConflictDoNothing({ target: agentChatRuns.sessionId });
  } catch (error) {
    warn('child run not recorded', input.sessionId)(error);
  }
}

/** Settle the running run of `sessionId` (a chat's own run is never settled here). A settled run keeps its first result. Best effort. */
export async function finishAgentChatRun(sessionId: string, status: 'done' | 'failed'): Promise<void> {
  await db
    .update(agentChatRuns)
    .set({ status, finishedAt: new Date() })
    .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.status, 'running'), eq(agentChatRuns.trigger, 'child')))
    .catch(warn('run not settled', sessionId));
}

/** A session stopped this long ago is treated as ended (the v0 rule, `lib/bots/runs.ts`). */
const STOPPED_RUN_SETTLE_MS = 6 * 60 * 60_000;
/** Rows one sweep settles at most. A larger backlog drains over the next ticks. */
const SWEEP_BATCH = 500;

/**
 * Settle every running child run whose session ended without a subagent
 * notice (a crash, a deploy, a stop): `completed` settles `done`; `failed`, a
 * deleted session (no row, or a string `metadata.deletedAt`) settles
 * `failed`; `stopped` before `now - 6 h` settles `done`. Chat runs are never
 * swept. At most 500 rows per call. A tick of the `bot-runs` worker job.
 */
export async function sweepStaleAgentChatRuns(now: Date = new Date()): Promise<{ settled: number }> {
  const stoppedBefore = new Date(now.getTime() - STOPPED_RUN_SETTLE_MS);
  const result = await db.execute(sql`
    WITH due AS (
      SELECT r.run_id,
             CASE
               WHEN s.session_id IS NULL OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string' OR s.status = 'failed' THEN 'failed'
               ELSE 'done'
             END AS next_status
        FROM kortix.agent_chat_runs r
        LEFT JOIN kortix.project_sessions s ON s.session_id = r.session_id
       WHERE r.status = 'running'
         AND r.trigger = 'child'
         AND (
           s.session_id IS NULL
           OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string'
           OR s.status IN ('completed', 'failed')
           OR (s.status = 'stopped' AND s.updated_at < ${stoppedBefore.toISOString()}::timestamptz)
         )
       ORDER BY r.created_at
       LIMIT ${SWEEP_BATCH}
       FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE kortix.agent_chat_runs r
       SET status = due.next_status,
           finished_at = ${now.toISOString()}::timestamptz
      FROM due
     WHERE r.run_id = due.run_id
       AND r.status = 'running'
    RETURNING r.run_id`);
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null | undefined)?.rows;
  return { settled: rows?.length ?? 0 };
}

/**
 * Replace the plan of a child run (`PUT …/sessions/:id/plan`). Null when
 * `sessionId` is no child run of a Bot chat in `projectId`.
 */
export async function setAgentChatRunPlan(projectId: string, sessionId: string, steps: readonly BotRunStep[]): Promise<{ run: RunRow; agentName: string } | null> {
  const [run] = await db
    .update(agentChatRuns)
    .set({ steps: steps.map((step) => ({ title: step.title, status: step.status })) })
    .where(
      and(
        eq(agentChatRuns.sessionId, sessionId),
        eq(agentChatRuns.trigger, 'child'),
        inArray(agentChatRuns.chatId, db.select({ chatId: agentChats.chatId }).from(agentChats).where(eq(agentChats.projectId, projectId))),
      ),
    )
    .returning();
  if (!run) return null;
  const [chat] = await db.select({ agentName: agentChats.agentName }).from(agentChats).where(eq(agentChats.chatId, run.chatId)).limit(1);
  return { run, agentName: chat?.agentName ?? '' };
}

/** A run on the wire: `bot_id` is the agent slug, no channel. Pure. */
export function serializeAgentChatRun(row: RunRow, botId: string): BotRun {
  return {
    run_id: row.runId,
    bot_id: botId,
    session_id: row.sessionId,
    parent_session_id: row.parentSessionId,
    trigger: row.trigger === 'chat' ? 'chat' : 'child',
    requested_by_user_id: row.requestedByUserId,
    space_id: null,
    title: row.title,
    status: row.status === 'done' || row.status === 'failed' ? row.status : 'running',
    created_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
    steps: Array.isArray(row.steps) ? row.steps : [],
  };
}

/**
 * The child runs of `chatIds`, newest first, at most `BOT_LIMITS.list_max`.
 * `recentOnly`: only runs created in the last {@link RECENT_RUN_DAYS} days.
 */
export async function loadChildRuns(chatIds: readonly string[], opts: { recentOnly: boolean; now?: Date } = { recentOnly: false }): Promise<RunRow[]> {
  if (chatIds.length === 0) return [];
  const since = new Date((opts.now ?? new Date()).getTime() - RECENT_RUN_DAYS * 24 * 60 * 60_000);
  return db
    .select()
    .from(agentChatRuns)
    .where(
      and(
        inArray(agentChatRuns.chatId, [...chatIds]),
        eq(agentChatRuns.trigger, 'child'),
        opts.recentOnly ? gte(agentChatRuns.createdAt, since) : undefined,
      ),
    )
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(BOT_LIMITS.list_max);
}

/**
 * The child runs of `chatIds` a Bot's counts read: each running run and each
 * run started in the last {@link RECENT_RUN_DAYS} days, with its session.
 */
export async function loadChildRunCounts(
  chatIds: readonly string[],
  now: Date = new Date(),
): Promise<Array<{ chatId: string; sessionId: string; running: boolean; recent: boolean }>> {
  if (chatIds.length === 0) return [];
  const since = new Date(now.getTime() - RECENT_RUN_DAYS * 24 * 60 * 60_000);
  const rows = await db
    .select({ chatId: agentChatRuns.chatId, sessionId: agentChatRuns.sessionId, status: agentChatRuns.status, createdAt: agentChatRuns.createdAt })
    .from(agentChatRuns)
    .where(
      and(
        inArray(agentChatRuns.chatId, [...chatIds]),
        eq(agentChatRuns.trigger, 'child'),
        sql`(${agentChatRuns.status} = 'running' or ${agentChatRuns.createdAt} >= ${since.toISOString()}::timestamptz)`,
      ),
    );
  return rows.map((row) => ({ chatId: row.chatId, sessionId: row.sessionId, running: row.status === 'running', recent: row.createdAt >= since }));
}
