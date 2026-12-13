// A person's saved file scope per agent (Drive-style Access Plan A5.5,
// decision AD25): what a new session of the agent sees of the person's own
// folder when its create names no `file_scope`. One row per (workspace,
// person, agent) in `kortix.agent_file_defaults`; only the person reads and
// writes it. A session copies the default when it is created
// (`resolveSessionFileScope`), so a later edit never touches a running session.
// A member who leaves or is removed loses their rows in the account's
// workspaces (`deleteMemberFileDefaults`, called by offboarding).

import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentFileDefaults, projectSessions } from '@kortix/db';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { type StoredFileScope, fileScopeMetadata, normalizeFileScope, sessionFileScope, sessionGoalFolder, withGoalFolder, withinScope } from './own-files';

export interface AgentFileDefault {
  paths: string[];
  updatedAt: Date;
}

/** The person's saved default for `agentName`, or null (none: the whole folder). */
export async function readAgentFileDefault(projectId: string, userId: string, agentName: string): Promise<AgentFileDefault | null> {
  const [row] = await db
    .select({ paths: agentFileDefaults.paths, updatedAt: agentFileDefaults.updatedAt })
    .from(agentFileDefaults)
    .where(and(eq(agentFileDefaults.projectId, projectId), eq(agentFileDefaults.userId, userId), eq(agentFileDefaults.agentName, agentName)))
    .limit(1);
  if (!row) return null;
  // Stored normalized; read it the same way, so a row written by hand never widens a session.
  const normalized = normalizeFileScope(Array.isArray(row.paths) ? row.paths.filter((p): p is string => typeof p === 'string') : []);
  return { paths: 'paths' in normalized ? normalized.paths : [], updatedAt: row.updatedAt };
}

/** Save the person's default (`paths` normalized already), or remove it (`null`): the whole folder again. */
export async function writeAgentFileDefault(projectId: string, userId: string, agentName: string, paths: string[] | null): Promise<AgentFileDefault | null> {
  const where = and(eq(agentFileDefaults.projectId, projectId), eq(agentFileDefaults.userId, userId), eq(agentFileDefaults.agentName, agentName));
  if (paths === null) {
    await db.delete(agentFileDefaults).where(where);
    return null;
  }
  const [row] = await db
    .insert(agentFileDefaults)
    .values({ projectId, userId, agentName, paths })
    .onConflictDoUpdate({
      target: [agentFileDefaults.projectId, agentFileDefaults.userId, agentFileDefaults.agentName],
      set: { paths, updatedAt: sql`now()` },
    })
    .returning({ paths: agentFileDefaults.paths, updatedAt: agentFileDefaults.updatedAt });
  return { paths: row!.paths, updatedAt: row!.updatedAt };
}

/**
 * Offboarding (accounts/core/offboard-member.ts): the person's saved defaults
 * in every workspace of `accountId` go. A re-invited member starts with none.
 */
export async function deleteMemberFileDefaults(accountId: string, userId: string): Promise<void> {
  const accountWorkspaces = db.select({ id: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, accountId));
  await db.delete(agentFileDefaults).where(and(eq(agentFileDefaults.userId, userId), inArray(agentFileDefaults.projectId, accountWorkspaces)));
}

/**
 * What a session's credential reaches of its person's folder besides Memory:
 * its stored file scope (`sessionFileScope`), with its goal's folder for a
 * session of one goal (`withGoalFolder`). Null for the whole folder, or for no
 * such session.
 */
export async function fileScopeOfSession(sessionId: string): Promise<string[] | null> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  const paths = row ? sessionFileScope(row.metadata) : null;
  return paths ? withGoalFolder(paths, sessionGoalFolder(row!.metadata)) : null;
}

/**
 * The part of its person's files a calling session passes on: its own picks,
 * null for the whole folder, or none (`[]`, the memory folder only) when the
 * session no longer exists, so a lost caller never widens a session. A goal
 * session's goal folder is not passed on (`withGoalFolder`).
 */
async function callerFileScope(sessionId: string): Promise<string[] | null> {
  const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row ? sessionFileScope(row.metadata) : [];
}

/** Why a create's `file_scope` is refused. */
export type FileScopeRefusal = { status: 400; code: 'file_scope_unavailable' | 'invalid_file_scope'; error: string };

/**
 * The file scope a new session stores in its metadata
 * (`FILE_SCOPE_METADATA_KEY`), from the create's `file_scope`:
 *
 * - `path_access` off: none is stored. A list is refused (400
 *   `file_scope_unavailable`); `null` or the field absent changes nothing and
 *   reads nothing, so the create runs the SQL it ran before (`--all-files`
 *   works in every workspace).
 * - a list: those paths (normalized; a path with `..` → 400 `invalid_file_scope`).
 * - `null`: nothing stored, the whole folder.
 * - absent: the calling session's scope (a session started from inside
 *   another), else the person's saved default for the agent, else nothing.
 *
 * A session started from inside another (`callerSessionId`: its parent, or the
 * session that asked for it without becoming its parent) never sees more of
 * the person's files than that session: its scope is cut to the caller's
 * (`withinScope`); a caller that no longer exists passes on none. Every
 * creator reaches this through `projects/session-lifecycle/file-scope.ts`.
 * `agentName` null (the create names no agent and none was picked yet): no
 * default applies.
 */
export async function resolveSessionFileScope(input: {
  pathAccess: boolean;
  projectId: string;
  userId: string;
  agentName: string | null;
  requested: readonly string[] | null | undefined;
  callerSessionId: string | null;
}): Promise<{ scope: StoredFileScope | null } | { refused: FileScopeRefusal }> {
  const { requested } = input;
  if (!input.pathAccess) {
    if (requested === undefined || requested === null) return { scope: null };
    return {
      refused: {
        status: 400,
        code: 'file_scope_unavailable',
        error: 'Choosing which of your files a session sees needs Drive-style access, which is off in this workspace. Start the session without file_scope.',
      },
    };
  }
  let wanted: StoredFileScope | null = null;
  if (Array.isArray(requested)) {
    const normalized = normalizeFileScope(requested);
    if ('invalid' in normalized) {
      return { refused: { status: 400, code: 'invalid_file_scope', error: `file_scope holds a path that is not inside your folder: ${JSON.stringify(normalized.invalid)}` } };
    }
    wanted = fileScopeMetadata(normalized.paths, 'session');
  }
  const caller = input.callerSessionId ? await callerFileScope(input.callerSessionId) : null;
  if (requested === undefined && !caller && input.agentName) {
    const saved = await readAgentFileDefault(input.projectId, input.userId, input.agentName);
    if (saved) wanted = fileScopeMetadata(saved.paths, 'default');
  }
  if (!caller) return { scope: wanted };
  return { scope: fileScopeMetadata(withinScope(wanted?.paths ?? null, caller), wanted?.from ?? 'parent') };
}
