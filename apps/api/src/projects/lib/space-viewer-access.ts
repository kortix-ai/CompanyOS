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
  const [access, guest] = await Promise.all([memberSpaceAccess(projectId, userId, bound), isGuest(projectId, userId)]);
  return guest ? { ...access, guestChannels: await joinedChannelIds(projectId, userId) } : access;
}

/** A workspace with no account fails closed: the caller reads as a guest. */
async function isGuest(projectId: string, userId: string): Promise<boolean> {
  const accountId = await accountKeyOfWorkspace(projectId);
  if (accountId === null) return true;
  // Loaded on use: suites that stub `iam/authorize` with an explicit export list import this module's callers.
  const { userIsGuestIn } = await import('../../iam/authorize');
  return userIsGuestIn(userId, accountId, projectId);
}
