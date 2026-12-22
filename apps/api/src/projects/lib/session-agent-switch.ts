/**
 * THE one way an existing session changes its agent (KRTX-5912).
 *
 * Every client reaches it: `PUT …/sessions/:id/agent` (web and mobile pickers,
 * the SDK's `switchAgent`, `kortix sessions agent`), a prompt whose
 * `overrides.agent` names another agent (`POST …/prompts`, older clients and
 * the SDK's `setAgent` + `send`), and Slack's "Switch agent" in a thread. The
 * conversation stays; `project_sessions.agent_name` moves and the next turns
 * run the new agent with its own prompt, tools, connectors and secrets.
 *
 * Ordering: a switch is accepted only while nothing of the session's queue is
 * waiting or running, so every accepted prompt runs on the agent the session
 * had when the prompt was accepted. A refusal changes nothing and names why.
 */
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../../iam/actions';
import type { Actor } from '../../iam/actor';
import { inboxSendState } from '../session-lifecycle/inbox-rows';
import { resolveAndAuthorizeAgentAs } from './agent-access';
import { loadProjectRow } from './project-access';
import { loadVisibleSession, sessionIsTombstoned } from './session-visibility';
import { agentLaunchableInProject } from './session-token-grant';
import { mayChangeSessionModel } from './session-model-change';
import { readSandboxConfigState, reloadDetail, reloadSessionConfig } from './session-reload';
import { ownerMayUseAgent, switchSessionAgent } from '../../config-releases/repoint';
import { viewAgentSwitchRefusal } from '../../config-releases/view';
import type { ProjectRow, ProjectSessionRow } from './serializers';

export interface SessionAgentSwitched {
  ok: true;
  agent_name: string;
  previous_agent: string | null;
  /** True when the running box loaded the agent now; false when it applies at the next start. */
  applied_live: boolean;
  detail?: string;
}

export interface SessionAgentSwitchRefused {
  ok: false;
  status: 400 | 403 | 409;
  body: { error: string; code: string };
}

const refused = (status: SessionAgentSwitchRefused['status'], code: string, error: string): SessionAgentSwitchRefused => ({
  ok: false,
  status,
  body: { error, code },
});

/** The agent a session row names, or null for none (`default` is the workspace default, not a name). */
export function sessionAgentNamed(agentName: string | null | undefined): string | null {
  const name = agentName?.trim();
  return name && name !== 'default' ? name : null;
}

/** The project and session fields the switch reads. */
type SwitchProject = Pick<ProjectRow, 'projectId' | 'accountId' | 'repoUrl' | 'defaultBranch' | 'manifestPath' | 'metadata'>;
type SwitchSession = Pick<ProjectSessionRow, 'agentName' | 'createdBy' | 'baseRef' | 'spaceId'>;

export async function switchSessionAgentInPlace(input: {
  loaded: { row: SwitchProject; userId: string };
  visible: { row: SwitchSession; canManageLifecycle: boolean };
  projectId: string;
  sessionId: string;
  to: string;
  /** Throws the 403 the caller can act on when the caller may not run `to`. */
  assertCallerMayRun: (agentName: string) => Promise<unknown>;
}): Promise<SessionAgentSwitched | SessionAgentSwitchRefused> {
  const { loaded, visible, projectId, sessionId } = input;
  const to = input.to.trim();
  if (!to) return refused(400, 'AGENT_NAME_REQUIRED', 'agent_name is required');
  // A switch restarts the runtime under the owner's work, as a reload does.
  if (!mayChangeSessionModel(visible)) {
    return refused(403, 'SESSION_AGENT_FORBIDDEN', 'Only the session owner or a workspace manager can switch this session agent');
  }
  const from = visible.row.agentName;
  if (to === from) {
    return { ok: true, agent_name: to, previous_agent: from, applied_live: false, detail: 'The session already runs this agent.' };
  }
  // `path_access` on (OQ2, AD32): the box holds its agent's view of the config; another agent runs in a new session.
  const viewRefusal = await viewAgentSwitchRefusal(loaded.row, from, to, 'store');
  if (viewRefusal) return refused(409, viewRefusal.code, viewRefusal.error);
  if (!(await agentLaunchableInProject(projectId, to))) {
    return refused(400, 'AGENT_NOT_DECLARED', `This workspace has no agent '${to}' that is turned on.`);
  }
  // The caller may run it (throws the 403 it can act on), and so may the
  // owner: a manager must not move someone's session onto an agent they may not run.
  await input.assertCallerMayRun(to);
  const subject = { projectId, accountId: loaded.row.accountId, sessionId, ownerUserId: visible.row.createdBy ?? null };
  if (!(await ownerMayUseAgent(subject, to))) {
    return refused(403, 'AGENT_NOT_AUTHORIZED', `The session owner may not run the agent '${to}'.`);
  }

  // A runtime swap ends a running turn, and a prompt already accepted must run
  // on the agent it was accepted under: refuse first, before the column moves.
  const [state, inbox] = await Promise.all([
    readSandboxConfigState({ sessionId, includeTurnState: true }),
    inboxSendState(sessionId),
  ]);
  if (state.reachable && state.turnInFlight !== false) {
    return refused(409, 'SESSION_BUSY', 'This session is working. Switch the agent when it is idle, or stop it first.');
  }
  if (inbox.pending) {
    return refused(409, 'SESSION_BUSY', 'A message is waiting to run in this session. Switch the agent after it runs, or remove it from the queue.');
  }
  if (!(await switchSessionAgent(subject, from, to, loaded.userId))) {
    return refused(409, 'AGENT_CHANGED', 'The session agent changed meanwhile. Read the session and try again.');
  }
  if (!state.reachable) {
    return { ok: true, agent_name: to, previous_agent: from, applied_live: false, detail: 'The session starts with this agent next time.' };
  }

  const result = await reloadSessionConfig({
    projectId,
    accountId: loaded.row.accountId,
    sessionId,
    repoUrl: loaded.row.repoUrl,
    defaultBranch: loaded.row.defaultBranch,
    manifestPath: loaded.row.manifestPath,
    baseRef: visible.row.baseRef ?? loaded.row.defaultBranch,
    projectMetadata: loaded.row.metadata,
    refreshRepo: false,
  });
  if (result.reason === 'session is mid-turn' || result.reason === 'could not confirm the session is idle') {
    // A turn started between the check and the swap: put the agent back.
    await switchSessionAgent(subject, to, from, loaded.userId);
    return refused(409, 'SESSION_BUSY', 'This session started working. Switch the agent when it is idle.');
  }
  return { ok: true, agent_name: to, previous_agent: from, applied_live: true, detail: reloadDetail(result) };
}

/**
 * The same switch for a person acting outside an HTTP request (Slack's "Switch
 * agent" in a thread): their own session visibility, lifecycle rights and agent
 * grants. The caller has checked the session-stop capability for `actor`.
 * Null when the person cannot see the session.
 */
export async function switchSessionAgentAs(input: {
  actor: Actor;
  projectId: string;
  sessionId: string;
  to: string;
}): Promise<SessionAgentSwitched | SessionAgentSwitchRefused | null> {
  const { actor, projectId, sessionId } = input;
  const row = await loadProjectRow(projectId);
  if (!row) return null;
  const loaded = { row, userId: actor.userId, actor };
  const visible = await loadVisibleSession(loaded, sessionId, null, null);
  if (!visible || sessionIsTombstoned(visible.row)) return null;
  try {
    return await switchSessionAgentInPlace({
      loaded,
      visible,
      projectId,
      sessionId,
      to: input.to,
      assertCallerMayRun: (agent) =>
        resolveAndAuthorizeAgentAs(actor, undefined, loaded, projectId, agent, null, PROJECT_ACTIONS.PROJECT_SESSION_START, visible.row.spaceId, sessionId),
    });
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) return refused(403, 'agent_not_accessible', error.message);
    throw error;
  }
}
