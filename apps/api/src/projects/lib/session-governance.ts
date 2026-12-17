/**
 * The compiled config one session's box carries: the one helper of the box
 * env build, the hot push after a save, and the reload's etag (Drive-style
 * Access Plan A5.1, gap G1).
 *
 * Not view mode (`path_access` off for the workspace, or the workspace not
 * seeded: read from the project row's metadata with no query): the compile
 * of today. A session without repository access gets its agent's own
 * compile, any other session the whole project's.
 *
 * View mode, with the config volume serving the workspace: the compile of
 * the session's view (`viewSessionGovernance`), byte for byte the one its
 * release carries, so the etag the reload compares and the release's agree.
 */
import { projectSessions } from '@kortix/db';
import { isMyKortixAgentName } from '@kortix/shared';
import { eq } from 'drizzle-orm';
import { viewModeOn } from '../../config-releases/view-mode';
import { db } from '../../shared/db';
import type { GitBackedProject } from '../git/types';
import { resolveCompiledAgentConfigForSession, resolveSelectedAgentConfigForSession } from './compile-agent-config';
import { buildMyKortixConfig } from './my-kortix-agent';

type CompileRead = NonNullable<Parameters<typeof resolveCompiledAgentConfigForSession>[2]>;

export interface GovernedSession {
  /** Read only for the view of a workspace that declares no agents: its owner's. */
  sessionId: string | null;
  /**
   * The agent the caller compiles for when the session has no repository
   * access: the env build's `agent_name ?? 'default'`, the push's and the
   * reload's `agent_name || null` (null: the whole project's compile).
   */
  agentName: string | null;
  repositoryAccess: boolean;
}

/** `project_sessions.created_by` and `account_id` of `sessionId`. */
async function sessionFacts(sessionId: string | null): Promise<{ createdBy: string | null; accountId: string } | null> {
  if (!sessionId) return null;
  const [row] = await db
    .select({ createdBy: projectSessions.createdBy, accountId: projectSessions.accountId })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  return row ?? null;
}

/** The compiled config the box of `session` carries, compiled at `ref`. */
export async function sessionGovernance(
  project: GitBackedProject & { metadata?: unknown },
  session: GovernedSession,
  ref: string | null | undefined,
  read: CompileRead = {},
): Promise<string | null> {
  // My Kortix is the platform's agent: no manifest declares it, so it never
  // compiles from one. Its config is the `mykortix` release variant's.
  if (isMyKortixAgentName(session.agentName)) return buildMyKortixConfig();
  if (viewModeOn(project)) {
    // Loaded on use: the config release modules reach back into projects/ (the cycle desired.ts names).
    const { viewSessionGovernance } = await import('../../config-releases/view-governance');
    const facts = await sessionFacts(session.sessionId);
    // AD88 (Strix review 14): a session a guest reached compiles the guest's view (`guestReachedView`).
    const viewSession = facts && session.sessionId ? { sessionId: session.sessionId, accountId: facts.accountId, agentName: session.agentName } : null;
    const own = await viewSessionGovernance(project, { agentName: session.agentName, owner: async () => facts?.createdBy ?? null, viewSession }, ref, read);
    if (own !== undefined) return own;
  }
  return !session.repositoryAccess && session.agentName !== null
    ? resolveSelectedAgentConfigForSession(project, session.agentName, ref, read)
    : resolveCompiledAgentConfigForSession(project, ref, read);
}
