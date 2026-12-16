/**
 * Drive-style Access Plan AD87, as the share dialog shows it before the save:
 * sharing an agent with someone whose workspace role is below the agent's
 * warns (they can act through the agent) and never blocks. The API answers
 * the same rule with `warning` (`apps/api/src/iam/agent-share-warning.ts`).
 *
 * An agent with no role of its own counts as the top of the ladder (`owner`)
 * until every agent holds one (AD86).
 */
import type { WorkspaceRole } from '@kortix/sdk';

const RANK: Record<WorkspaceRole, number> = { owner: 5, admin: 4, manager: 3, member: 2, guest: 1 };

/** A person's rung from the access listing: the account role for owner, admin and guest, else the project role. */
export function personWorkspaceRole(member: {
  account_role: string;
  effective_project_role: string | null;
} | undefined): WorkspaceRole | null {
  if (!member) return null;
  if (member.account_role === 'owner' || member.account_role === 'admin') return member.account_role;
  if (member.effective_project_role === 'manager') return 'manager';
  if (member.effective_project_role === 'member' || member.account_role === 'member') return 'member';
  return member.account_role === 'guest' ? 'guest' : null;
}

/** Whether a share with people at `personRoles` warns for an agent at `agentRole` (null: no role, the top). */
export function agentShareWarns(agentRole: WorkspaceRole | null, personRoles: readonly (WorkspaceRole | null)[]): boolean {
  const agent = RANK[agentRole ?? 'owner'];
  return personRoles.some((role) => role === null || RANK[role] < agent);
}
