/**
 * The agent a trigger or event handler starts. `default` resolves exactly as
 * session creation resolves it (KRTX-1720): kortix.yaml's `default_agent`
 * first; the metadata mirror, which can lag a git push, only when the manifest
 * names none. Every path that lets someone start a handler's agent (create,
 * manual run, an emit, an automatic fire) asks about this name, never the
 * `default` sentinel.
 */
import type { Context } from 'hono';
import type { Actor } from '../../iam/actor';
import { actorForUser } from '../../iam/actor';
import { PROJECT_ACTIONS } from '../../iam';
import { loadProjectAgents } from '../agents';
import { assertActorMayRunAgent } from './agent-access';
import { withProjectGitAuth } from './git';
import { assertMayRunAgent } from './http-agent-access';
import type { ProjectRow } from './serializers';
import { resolveSessionAgentName } from './session-create';

export async function resolveHandlerAgent(project: ProjectRow, agent: string): Promise<string> {
  if (agent !== 'default') return agent;
  const mirrored = (project.metadata as Record<string, unknown> | null)?.default_agent;
  const manifest = await loadProjectAgents(await withProjectGitAuth(project), { forceRefresh: 'tip-proof' }).catch(() => null);
  return resolveSessionAgentName({
    requestedAgent: null,
    manifestDefaultAgent: manifest?.defaultAgent?.trim() || null,
    mirroredDefaultAgent: typeof mirrored === 'string' && mirrored.trim() ? mirrored.trim() : null,
  });
}

/** May the caller start, through a handler, the agent `agent` names? Throws `403 agent_not_accessible`; returns the agent. */
export async function authorizeHandlerAgent(c: Context, loaded: { row: ProjectRow; userId: string }, agent: string, action: string): Promise<string> {
  const name = await resolveHandlerAgent(loaded.row, agent);
  await assertMayRunAgent(c, loaded.row.accountId, loaded.row.projectId, name, action);
  return name;
}

/**
 * Why a runtime handler's owner may no longer start its agent, or null when
 * they may: an automatic fire re-asks, so a grant withdrawn after the handler
 * was built stops it.
 */
export async function ownerAgentRefusal(project: ProjectRow, ownerUserId: string, agent: string): Promise<string | null> {
  const name = await resolveHandlerAgent(project, agent);
  const actor: Actor = actorForUser(ownerUserId, project.accountId);
  try {
    await assertActorMayRunAgent(actor, null, project.projectId, name, PROJECT_ACTIONS.PROJECT_TRIGGER_FIRE);
    return null;
  } catch {
    return `this handler's owner may not run the ${name} agent`;
  }
}
