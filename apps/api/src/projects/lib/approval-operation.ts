/**
 * What approving a held Kortix API call takes from the approver.
 *
 * Who may decide on a call at all is `approval-authority.ts`: a manager, or
 * the person who launched the session. Approving a call of the `kortix`
 * connector also needs the permission the operation itself needs: an approval
 * lends the approver's authority, so a person lends only what they hold.
 * Denying a call needs no more than the right to decide.
 *
 * The run of the approved call asks again, for every permission its handler
 * checks (`authorize`, `approver_insufficient`).
 */
import { authorize } from '../../iam/authorize';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';
import type { Actor } from '../../iam/actor';
import { operationById } from '../../shared/operation-registry';

/** The IAM action of a held `kortix.<operation>` call; null for another connector's call and for an operation with none. */
export function approvalActionOf(actionPath: string): string | null {
  const prefix = `${KORTIX_CONNECTOR_SLUG}.`;
  if (!actionPath.startsWith(prefix)) return null;
  const action = operationById(actionPath.slice(prefix.length))?.operation.action;
  return action && action !== 'none' ? action : null;
}

/** The action `approver` would need to approve this call and does not hold; null when they may approve it. */
export async function approverMissingAction(approver: Actor, projectId: string, actionPath: string): Promise<string | null> {
  const action = approvalActionOf(actionPath);
  if (!action) return null;
  return (await authorize(approver, action, { type: 'project', id: projectId })).allowed ? null : action;
}

/** The refusal every surface shows. */
export const approverLacksMessage = (action: string) =>
  `You can't approve this: it needs the "${action}" permission, which your role does not include. Someone who has it can approve it. You can still deny it.`;
