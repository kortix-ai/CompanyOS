/**
 * A `managed_pi` session as Kortix reads it: its session-log pages (for the
 * adapter's `/kortix/runtime/log` and for `GET …/sessions/:id/log`), and the
 * Kortix message ids its prompts carried. Managed PI keeps every session's
 * history readable while its sandbox is stopped, so a read never wakes it.
 */
import { and, eq } from 'drizzle-orm';
import { sessionSandboxes } from '@kortix/db';
import { db } from '../shared/db';
import { ManagedPiHttpError, managedPiJson, type ManagedPiSession } from '../platform/providers/managed-pi/client';
import { rootThread, toSessionLogMessage, type MpMessage } from './translate';

export const PAGE_MAX = 200;

export const sessionPath = (id: string) => `/v1/sessions/${encodeURIComponent(id)}`;
export const managedPiMessageId = (seq: number) => `msg_${String(seq).padStart(10, '0')}`;

// replica-local: Kortix message ids by Managed PI message id, per session, as this
// replica admitted them. A miss shows the Managed PI id: correct, only not the
// id the sender's optimistic message carried.
const kortixIds = new Map<string, Map<string, string>>();
const KORTIX_IDS_MAX_SESSIONS = 2_000;
// replica-local: prompt message ids already admitted, per session (a retried delivery answers deduplicated).
const admitted = new Map<string, Set<string>>();

export function rememberId(session: string, managedPiId: string, kortixId: string) {
  if (kortixIds.size >= KORTIX_IDS_MAX_SESSIONS && !kortixIds.has(session)) kortixIds.delete(kortixIds.keys().next().value!);
  let m = kortixIds.get(session);
  if (!m) kortixIds.set(session, (m = new Map()));
  m.set(managedPiId, kortixId);
  let a = admitted.get(session);
  if (!a) admitted.set(session, (a = new Set()));
  a.add(kortixId);
  if (admitted.size > KORTIX_IDS_MAX_SESSIONS) admitted.delete(admitted.keys().next().value!);
}

/** The session's map, created on first use: a stream holds it and sees ids remembered later. */
export function idsOf(session: string): ReadonlyMap<string, string> {
  let m = kortixIds.get(session);
  if (!m) {
    if (kortixIds.size >= KORTIX_IDS_MAX_SESSIONS) kortixIds.delete(kortixIds.keys().next().value!);
    kortixIds.set(session, (m = new Map()));
  }
  return m;
}

/** Prompt message ids this replica admitted for the session. */
export const admittedIds = (session: string): ReadonlySet<string> => admitted.get(session) ?? new Set();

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
  const ids = idsOf(externalId);
  let messages = page.data.map((m) => toSessionLogMessage(m, externalId, ids));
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
