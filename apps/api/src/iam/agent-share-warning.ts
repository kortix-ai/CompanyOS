/**
 * Drive-style Access Plan AD87: sharing an agent with a person whose
 * workspace role is below the agent's warns (they can act through the agent)
 * and never blocks. The share routes add the warning to their answer; the
 * share dialog shows the same rule before the save
 * (`packages/ui/src/access/access/agent-share-warning.ts`).
 *
 * The agent's role is the ladder rung its service account holds
 * ({@link serviceAccountLadderRole}). AD86 binds one to every agent (task
 * B5); until then, an agent with none counts as the top of the ladder, so
 * every share with someone below an owner warns.
 */
import { activeAgentServiceAccountId } from '../repositories/service-accounts';
import { actorForUser } from './actor';
import { serviceAccountLadderRole, workspaceRoleFor } from './authorize';
import { workspaceRoleRank, type WorkspaceRole } from './roles';

export const AGENT_ROLE_ABOVE_PERSON = 'agent_role_above_person' as const;

export interface AgentShareWarning {
  code: typeof AGENT_ROLE_ABOVE_PERSON;
  message: string;
  agent: string;
  /** The agent's rung; `owner` for an agent with no role of its own. */
  agent_role: WorkspaceRole;
  /** The person's rung in the workspace; `member` for everyone in it. */
  person_role: WorkspaceRole | null;
}

/** Pure: the warning for one share, or null when the person's rung is at least the agent's. */
export function agentShareWarningFor(agent: string, agentRole: WorkspaceRole | null, personRole: WorkspaceRole | null): AgentShareWarning | null {
  const effective: WorkspaceRole = agentRole ?? 'owner';
  if (personRole !== null && workspaceRoleRank(personRole) >= workspaceRoleRank(effective)) return null;
  return {
    code: AGENT_ROLE_ABOVE_PERSON,
    message: `This agent's role (${effective}) is above ${personRole ?? 'no role'}: they can act through the agent with its rights.`,
    agent,
    agent_role: effective,
    person_role: personRole,
  };
}

/**
 * The warning for sharing agent `agentName` of project `projectId` with one
 * principal: a person (`user`/`member`) at their workspace role, everyone in
 * the workspace (`project`) at `member`. A group: null (its members' roles
 * differ; each person's own share warns).
 */
export async function agentShareWarning(input: {
  accountId: string;
  projectId: string;
  agentName: string;
  principal: { type: string; id: string };
}): Promise<AgentShareWarning | null> {
  const { accountId, projectId, agentName, principal } = input;
  const personRole: WorkspaceRole | null | undefined =
    principal.type === 'project'
      ? 'member'
      : principal.type === 'user' || principal.type === 'member'
        ? await workspaceRoleFor(actorForUser(principal.id, accountId), projectId)
        : undefined;
  if (personRole === undefined) return null;
  const serviceAccountId = await activeAgentServiceAccountId({ accountId, projectId, agentName });
  const agentRole = serviceAccountId ? await serviceAccountLadderRole(serviceAccountId, accountId, projectId) : null;
  return agentShareWarningFor(agentName, agentRole, personRole);
}
