import { userIsGuestIn } from '../../iam/authorize';
import { accountKeyOfWorkspace } from '../../workspaces/rows';

/**
 * Drive-style Access Plan AD88: whether `userId` joins a chat thread's session
 * in `projectId` only when its owner approves them by name. The
 * `project_open` policy admits every workspace member who posts, which is
 * "everyone in the workspace" and so reaches no guest: a guest asks the owner,
 * as under the approval policy. A read failure counts as a guest (fail
 * closed: the owner still decides).
 */
export async function joinsOnlyByName(projectId: string, userId: string): Promise<boolean> {
  try {
    const accountId = await accountKeyOfWorkspace(projectId);
    return accountId ? await userIsGuestIn(userId, accountId, projectId) : true;
  } catch {
    return true;
  }
}
