/**
 * A `managed_pi` session as Kortix reads it: its session-log pages (for the
 * adapter's `/kortix/runtime/log` and for `GET …/sessions/:id/log`). Managed PI keeps every session's
 * history readable while its sandbox is stopped, so a read never wakes it.
 */
import { and, eq } from 'drizzle-orm';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { db } from '../shared/db';
import { ManagedPiHttpError, managedPiJson, type ManagedPiSession } from '../platform/providers/managed-pi/client';
import { rootThread, toSessionLogMessage, type MpMessage } from './translate';

export const PAGE_MAX = 200;

export const sessionPath = (id: string) => `/v1/sessions/${encodeURIComponent(id)}`;
export const managedPiMessageId = (seq: number) => `msg_${String(seq).padStart(10, '0')}`;

/** A Kortix message id as the prompt route mints it (`msg_` + up to 64 id characters). */
export const isKortixMessageId = (id: unknown): id is string => typeof id === 'string' && /^msg_[A-Za-z0-9_-]{1,64}$/.test(id);

/** What the Kortix session's row says it runs: its agent, and the model picked for it. */
export async function storedChoice(externalId: string): Promise<{ agentName: string; model: string | null } | null> {
  const [row] = await db
    .select({ agentName: projectSessions.agentName, metadata: projectSessions.metadata })
    .from(sessionSandboxes)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, sessionSandboxes.sessionId))
    .where(and(eq(sessionSandboxes.externalId, externalId), eq(sessionSandboxes.provider, 'managed_pi')))
    .limit(1);
  if (!row) return null;
  const model = (row.metadata as { model?: unknown } | null)?.model;
  return { agentName: row.agentName, model: typeof model === 'string' && model ? model : null };
}

/** A session made before agents were shared: its Platinum agent has every tool, so it gets no project secret. */
export const isFirstStage = (s: ManagedPiSession) => !s.metadata?.kortix_shared_agent;

/** Why a session may not run as it is; null when it may. */
export function outdated(s: ManagedPiSession, agentName: string | undefined): string | null {
  if (isFirstStage(s)) return null;
  if (agentName !== s.metadata?.kortix_agent) return 'This session was made with another agent. Start a new session.';
  if (s.metadata?.kortix_outdated) return "This session's agent has fewer tools now. Start a new session.";
  return null;
}

/** A Managed PI failure as the daemon contract's error answer. */
export function upstreamError(err: unknown) {
  if (err instanceof ManagedPiHttpError) {
    return { status: err.status >= 500 ? 502 : err.status, body: { error: err.message, code: err.code ?? 'managed_pi_error' } };
  }
  return { status: 502, body: { error: err instanceof Error ? err.message : String(err), code: 'managed_pi_unreachable' } };
}

/** The session log page (`GET /kortix/runtime/log`): a page of the root thread, as kortixd answers it. */
export async function logPage(
  externalId: string,
  q: { beforeSeq: number | null; afterSeq: number | null; limit: number },
  session: ManagedPiSession,
) {
  const query = new URLSearchParams({ limit: String(q.afterSeq !== null ? PAGE_MAX : q.limit) });
  if (q.beforeSeq !== null) query.set('before', String(q.beforeSeq));
  const page = await managedPiJson<{ data: MpMessage[]; has_more: boolean }>(`${sessionPath(externalId)}/messages?${query}`);
  let messages = page.data.map((m) => toSessionLogMessage(m, externalId));
  let hasMore = page.has_more;
  if (q.afterSeq !== null) {
    const after = messages.filter((m) => m.seq > q.afterSeq!);
    messages = after.slice(0, q.limit);
    hasMore = after.length > q.limit;
  }
  return {
    session: {
      schema: 'kortix.session/2',
      v: 1,
      session_id: externalId,
      title: null,
      created_at: session.created_at,
      harness: { current: 'pi', history: [] },
      selection: { agent: null, model: null },
      todos: [],
      pending: { questions: [], permissions: [] },
    },
    generation: 0,
    threads: [rootThread(externalId, session.created_at)],
    thread_id: externalId,
    messages,
    has_more: hasMore,
  };
}

/**
 * `GET …/sessions/:id/log` for a session on the `managed_pi` provider: the page
 * from Managed PI, any page, whether or not its sandbox runs. Null when the
 * session is not on Managed PI (the caller reads the stored log).
 */
/**
 * The service key of a session on the `managed_pi` provider (`session_sandboxes.config.serviceKey`),
 * by its Managed PI session id. Undefined for any other provider's row: the adapter
 * never accepts a box's credential.
 */
export async function managedPiServiceKey(externalId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ config: sessionSandboxes.config })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.externalId, externalId), eq(sessionSandboxes.provider, 'managed_pi')))
    .limit(1);
  const key = (row?.config as Record<string, unknown> | undefined)?.serviceKey;
  return typeof key === 'string' && key ? key : undefined;
}

/** The Managed PI session id of a Kortix session on the `managed_pi` provider, else null. */
export async function managedPiSessionOf(sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ externalId: sessionSandboxes.externalId })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.sessionId, sessionId), eq(sessionSandboxes.provider, 'managed_pi')))
    .limit(1);
  return row?.externalId ?? null;
}

export async function readManagedPiLogPage(id: string, input: { threadId: string | null; beforeSeq: number | null; limit: number }) {
  if (input.threadId && input.threadId !== id) return 'unknown_thread' as const;
  const session = await managedPiJson<ManagedPiSession>(sessionPath(id));
  return logPage(id, { beforeSeq: input.beforeSeq, afterSeq: null, limit: Math.min(input.limit, PAGE_MAX) }, session);
}
