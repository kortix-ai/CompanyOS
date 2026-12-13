/**
 * What the agent page reads about the caller (Drive-style Access Plan A7.2,
 * A7.7), with `path_access` on and the config volume serving the workspace:
 * their level on the agent's file `/Agents/<name>.yaml`, the keys a save at
 * `write` applies, and their own open suggestion that holds the file.
 *
 * Flag off, or the volume does not serve the workspace: nothing is read and
 * the agent config answer is today's.
 */

import { authorize } from '../../iam';
import type { Actor } from '../../iam/actor';
import { AGENT_CONTENT_KEYS, AGENT_FILE_MANAGE_ACTION, AGENT_WRITE_KEYS, generalAccessOn, personAgentFileLevel } from '../../iam/path-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { actsAsPerson } from '../held-changes';
import type { ConfigWriterRef } from './config-save';
import type { HeldRead } from '../trigger-types';

/** The caller's level on an agent's file and the keys a save at `write` applies (`GET …/agents/:name/config` `access`). */
export interface AgentConfigAccess {
  level: 'read' | 'write' | 'manage';
  saves: string[];
}

/** The agent's keys a save at `write` applies: its content and its skills list. Any other key is a permission line (manage). */
export const AGENT_SAVES_AT_WRITE: readonly string[] = [...AGENT_CONTENT_KEYS, ...AGENT_WRITE_KEYS].sort();

/** True when the agent page reads the caller's level and suggestion: `path_access` on, the volume serving, a person. */
export function agentPageReadsLevel(project: { metadata: unknown }, store: string, actor: Actor): boolean {
  return store === 'volume' && resolveFeatureFlag(project.metadata, 'path_access') && actsAsPerson(actor);
}

/**
 * The person's level on `/Agents/<agentName>.yaml`: manage with
 * `project.agent.write` (the role rule), else their grants and general access
 * (`personAgentFileLevel`). Null for a person who does not see the file: the
 * route then answers as before.
 */
export async function agentConfigAccessFor(
  actor: Actor,
  project: { projectId: string; metadata: unknown },
  agentName: string,
): Promise<AgentConfigAccess | null> {
  const verdict = await authorize(actor, AGENT_FILE_MANAGE_ACTION, { type: 'project', id: project.projectId });
  const level = verdict.allowed
    ? 'manage'
    : await personAgentFileLevel(actor, project.projectId, agentName, { general: generalAccessOn(project.metadata) });
  if (level === 'none') return null;
  return { level, saves: [...AGENT_SAVES_AT_WRITE] };
}

/**
 * The writer whose held copy the agent page reads: the person only. A
 * session's held copy stays out of the read (its edits read it through the
 * write routes, P4.4), and Kortix itself holds none.
 */
export function personHeldReader(writer: ConfigWriterRef): ConfigWriterRef {
  return async () => {
    const who = await writer();
    return who && !who.system && !who.sessionPrincipal ? who : null;
  };
}

/** The caller's open suggestion as the agent config answer names it, when the read laid it over the head and it holds `agentFile`. */
export function agentSuggestionOf(held: HeldRead | undefined, agentFile: string): { cr_id: string; number: number; revision?: number } | null {
  if (!held || held.number === undefined || !(agentFile in held.files)) return null;
  return { cr_id: held.crId, number: held.number, ...(held.revision !== undefined ? { revision: held.revision } : {}) };
}
