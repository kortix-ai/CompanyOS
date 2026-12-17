/**
 * Drive-style Access Plan AD88: the guest role exists only where Drive-style
 * access (`path_access`) decides. A guest sees only what is shared with them
 * by name, and only path access shares a file or folder by name. With the
 * flag off nothing changes: the routes that write a guest role (an invite or a
 * direct add, a role change, an IAM assignment) refuse it.
 */
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import { activeProjectIdsOf } from './workspace-facts';

/** The refusal body of a guest role written where `path_access` is off (400). */
export const GUEST_NEEDS_PATH_ACCESS = {
  error: 'The guest role needs Drive-style access (path_access) on this workspace. Kortix turns it on.',
  code: 'guest_needs_path_access',
} as const;

/**
 * Whether the guest role may be written: `path_access` resolves on in
 * workspace `projectId` (a project role), or, with none (an account role, which
 * reaches every project of the account at the guest tier), in each active
 * project of the account. An account with no active project: no.
 */
export async function guestRoleAvailable(accountId: string, projectId: string | null): Promise<boolean> {
  const targets = projectId ? [projectId] : await activeProjectIdsOf(accountId);
  if (targets.length === 0) return false;
  const verdicts = await Promise.all(targets.map((id) => projectFeatureFlagEnabled(id, 'path_access')));
  return verdicts.every(Boolean);
}
