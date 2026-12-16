import { and, eq } from 'drizzle-orm';
import { projectSessionGrants, projectSessions } from '@kortix/db';
import { db } from '../../shared/db';

/**
 * Whether a chat thread member stays out of the thread's session: the
 * session, or a session it started, holds a value only its person may use
 * (projects/lib/secret-audience.ts `sessionHoldingPersonOnlySecretsIn`).
 * Joining it through its thread is refused as sharing it is
 * (`PERSONAL_SECRET_REQUIRES_PRIVATE_SESSION`): an env var cannot be taken
 * back out of a running box. A member who already joined is not asked again:
 * their turn marked the session reached by others, and no such value enters
 * it since. A session that is gone keeps everyone out.
 */
export async function sessionKeepsToItsOwner(input: { projectId: string; sessionId: string; userId: string }): Promise<boolean> {
  const [joined] = await db
    .select({ grantId: projectSessionGrants.grantId })
    .from(projectSessionGrants)
    .where(and(
      eq(projectSessionGrants.sessionId, input.sessionId),
      eq(projectSessionGrants.principalType, 'member'),
      eq(projectSessionGrants.principalId, input.userId),
    ))
    .limit(1);
  if (joined) return false;
  const [session] = await db
    .select({ accountId: projectSessions.accountId })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, input.sessionId))
    .limit(1);
  if (!session) return true;
  // Loaded on use: the projects surface must not load with the channel modules.
  const { sessionHoldingPersonOnlySecretsIn } = await import('../../projects/surface');
  const held = await sessionHoldingPersonOnlySecretsIn({
    accountId: session.accountId,
    projectId: input.projectId,
    scope: { sessionAndStarted: input.sessionId, projectId: input.projectId },
  });
  return held !== null;
}

/** What a member who stays out is told, on every channel. */
export const KEEPS_TO_OWNER_NOTICE =
  'This Kortix session holds secrets only its owner may use, so it stays theirs alone. Start a new conversation if you want Kortix to work with you.';

/** What the owner is told when they approve a member into such a session. */
export const KEEPS_TO_OWNER_DECISION =
  'This session holds secrets only you may use, so no one else can join it. Remove them from the session in Kortix, or start a new conversation together.';
