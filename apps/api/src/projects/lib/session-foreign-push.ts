/**
 * A push to a session's own branch by anyone but that session: a person, or
 * another session that may push any ref. From then on the branch holds more
 * than the session's own work, so the session's requests no longer merge by
 * themselves (change-request-automerge.ts, `CR_AUTOMERGE_FOREIGN_PUSH`).
 *
 * The git proxy writes the mark before it forwards such a push, and refuses
 * the push when the write fails. Nothing clears the mark. The key is
 * server-managed: `POST` and `PATCH /sessions` refuse it.
 */
import { projectSessions } from '@kortix/db';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import type { SERVER_MANAGED_SESSION_METADATA_KEYS } from './session-metadata-keys';
import { projectSessionMetadataMerge } from './session-metadata-merge';

/** `project_sessions.metadata` key of the mark: `{ at }`, the time of the latest such push. It names no one. */
export const SESSION_FOREIGN_PUSH_KEY = 'auto_merge_foreign_push' satisfies (typeof SERVER_MANAGED_SESSION_METADATA_KEYS)[number];

/**
 * Marks each session of `projectId` whose own branch is one of `branches`,
 * except the pushing session itself. Returns how many sessions it marked.
 * Throws when the write fails: the caller refuses the push.
 */
export async function markForeignSessionBranchPush(input: {
  projectId: string;
  branches: readonly string[];
  /** The pushing session; null for a person's push. */
  pusherSessionId: string | null;
}): Promise<number> {
  if (input.branches.length === 0) return 0;
  const marked = await db
    .update(projectSessions)
    .set({ metadata: projectSessionMetadataMerge({ [SESSION_FOREIGN_PUSH_KEY]: { at: new Date().toISOString() } }) })
    .where(
      and(
        eq(projectSessions.projectId, input.projectId),
        inArray(projectSessions.branchName, [...input.branches]),
        input.pusherSessionId ? ne(projectSessions.sessionId, input.pusherSessionId) : undefined,
      ),
    )
    .returning({ sessionId: projectSessions.sessionId });
  return marked.length;
}

/** Did anyone but the session push to its branch? True for a session that no longer exists: nothing vouches for its branch. */
export async function sessionHasForeignPush(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ marked: sql<boolean>`(${projectSessions.metadata} -> ${SESSION_FOREIGN_PUSH_KEY}::text) is not null` })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return row ? row.marked === true : true;
}
