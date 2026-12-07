/**
 * A session's own box wakes its session: a background job it started
 * finished, or a Monitor it armed saw an event. The box writes the
 * model-facing text; the API delivers it through the notice path
 * (`session-notice-batch.ts`): coalesced with the session's other waiting
 * notices, steered into a running turn, else a new turn, waking a parked box.
 *
 * A session may not message itself (`peer-messages` answers `recipient_is_self`),
 * so this is the box's one way to start a turn of its own session.
 */
import { projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { sessionIsTombstoned } from './lib/session-visibility';
import { enqueueSessionNotice } from './session-notice-batch';

export interface TaskNotice {
  projectId: string;
  accountId: string;
  sessionId: string;
  /** The person the session's token acts for: a running turn takes the steer only from its prompter. */
  actorUserId: string | null;
  text: string;
  /** The box's idempotency key; a repeat inserts nothing. */
  key: string;
}

/** Enqueue the notice into its own session. Null when the session is not a live session of that project and account. */
export async function postTaskNotice(notice: TaskNotice): Promise<{ deduped: boolean } | null> {
  const [row] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(
      eq(projectSessions.sessionId, notice.sessionId),
      eq(projectSessions.projectId, notice.projectId),
      eq(projectSessions.accountId, notice.accountId),
    ))
    .limit(1);
  if (!row || sessionIsTombstoned(row)) return null;
  const { deduped } = await enqueueSessionNotice({
    source: 'system:task',
    projectId: notice.projectId,
    accountId: notice.accountId,
    sessionId: notice.sessionId,
    actorUserId: notice.actorUserId,
    text: notice.text,
    key: `task:${notice.sessionId}:${notice.key}`,
    authorSessionId: notice.sessionId,
  });
  return { deduped };
}
