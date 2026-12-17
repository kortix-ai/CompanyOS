/**
 * The caller's channel access facts in a project (`shared/space-access.ts`),
 * with the guest rule (Drive-style Access Plan AD88; Strix review 7 of PR
 * #14665). A guest sees only what is shared with them by name: a channel only
 * when a `project_space_members` row names them. `canSeeSpace` reads it, so
 * the channel list, every `/spaces/:spaceId/*` route, Bots, space posts,
 * triggers and session create close the rest of the channels to a guest.
 */
import { memberSpaceAccess, type SpaceAccess } from '../../shared/space-access';
import { accountKeyOfWorkspace } from '../../workspaces/rows';
import { joinedChannelIds } from './project-space-members';

/** `bound`: `callerKortixSessionId(c)`. `userId`: the person, a bound token's launcher. */
export async function spaceAccessFor(projectId: string, userId: string, bound: string | null): Promise<SpaceAccess> {
  // AD88 (Strix review 14): a session token a guest reached reads as a guest (`readerOf`), as that guest when its
  // agent does not stand in for them.
  const reader = await readerIn(projectId, userId, bound);
  const access = await memberSpaceAccess(projectId, reader.userId, bound);
  return reader.guest ? { ...access, guestChannels: await joinedChannelIds(projectId, reader.userId) } : access;
}

/** A workspace with no account fails closed: the caller reads as a guest. */
async function readerIn(projectId: string, userId: string, bound: string | null): Promise<{ userId: string; guest: boolean }> {
  const accountId = await accountKeyOfWorkspace(projectId);
  if (accountId === null) return { userId, guest: true };
  // Loaded on use: suites that stub `iam/authorize` with an explicit export list import this module's callers.
  const { readerOf } = await import('../../iam/authorize');
  return readerOf({ userId, accountId, projectId, bound });
}
