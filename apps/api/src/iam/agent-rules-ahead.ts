/**
 * What the agent rule gate decides for a request an agent session has not
 * sent yet (middleware/agent-operation-gate.ts decides each one it sends).
 *
 * For a reader that must say now what the agent may do on its own later: the
 * project folder's write level (drives/project-folder.ts) follows the change
 * request routes, and the gate decides those before their handlers run.
 *
 * It takes the operation as its route declares it, not from the route
 * registry: only a process that mounts the routes builds the registry
 * (app.ts), and the drive worker mounts none. A test holds each descriptor
 * equal to its route's in the fields the rules read: id, action, exposure,
 * method (unit-agent-rules-ahead).
 */
import type { AgentGrant } from '@kortix/db';
import { PROJECT_ACTIONS } from './actions';
import { config } from '../config';
import { loadPlatformConnectorRules, loadProjectPoliciesFor } from '../connectors/project-policies';
import type { Operation } from '../shared/operation-registry';
import { agentPolicySet } from './agent-scope';
import { enforcedSessionTrust } from './enforced-session-trust';
import { KORTIX_CONNECTOR_SLUG, decideKortixOperation, decideListOnly, isKortixPolicy } from './kortix-rules';

/** `POST /v1/workspaces/:workspaceId/change-requests`, as its route declares it. */
export const CHANGE_REQUEST_OPEN: Operation = {
  id: 'change_requests.create',
  action: PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
  exposure: 'agent',
  method: 'POST',
  summary: null,
  tags: [],
};

/** `POST /v1/workspaces/:workspaceId/change-requests/:crId/merge`, as its route declares it. */
export const CHANGE_REQUEST_MERGE: Operation = {
  id: 'change_requests.merge',
  action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
  exposure: 'agent',
  method: 'POST',
  summary: null,
  tags: [],
};

/** `GET /v1/projects/:projectId/files/content`, a config file read, as its route declares it. */
export const CONFIG_FILE_READ: Operation = {
  id: 'files.content.get',
  action: PROJECT_ACTIONS.PROJECT_FILE_READ,
  exposure: 'agent',
  method: 'GET',
  summary: null,
  tags: [],
};

/** `GET /v1/drives/:driveId/files/content`, a Files read, as its route declares it. */
export const DRIVE_FILE_READ: Operation = {
  id: 'drives.files.content.get',
  action: PROJECT_ACTIONS.PROJECT_READ,
  exposure: 'agent',
  method: 'GET',
  summary: null,
  tags: [],
};

/**
 * True when the gate would let the session's request run with no person
 * (`always_run`); false for Ask and Block. The inputs are the gate's: the
 * project's `kortix.` rules, the agent's rule set on `kortix` and the
 * connector's base rules, and the session's trust. With no request there are
 * no arguments, so a rule with conditions is read as the rules engine reads
 * unknown arguments: its Block and Ask apply, its Allow does not
 * (connectors/policy.ts `ruleApplies`). The rules switched off
 * (`KORTIX_AGENT_RULES=0`): the gate's list-only decision.
 *
 * `sessionId` null: the agent with no session (decision AD83, what a person
 * reads through an agent they may use), at its own trust; `agentName` names
 * its access row on `kortix`, which names its rule set as the gate reads it.
 */
export async function agentOperationRunsAhead(input: {
  projectId: string;
  sessionId: string | null;
  grant: AgentGrant | null;
  operation: Operation;
  agentName?: string;
}): Promise<boolean> {
  const { operation, grant } = input;
  if (config.KORTIX_AGENT_RULES === false) return decideListOnly(operation, grant).action === 'always_run';
  const setName = agentPolicySet(grant, KORTIX_CONNECTOR_SLUG);
  const [stored, own, trust] = await Promise.all([
    loadProjectPoliciesFor(input.projectId),
    loadPlatformConnectorRules(input.projectId, KORTIX_CONNECTOR_SLUG, setName, input.agentName ?? null),
    input.sessionId ? enforcedSessionTrust(input.projectId, input.sessionId) : Promise.resolve('principal' as const),
  ]);
  const decision = decideKortixOperation({
    operation,
    grant,
    projectPolicies: stored.filter(isKortixPolicy),
    setPolicies: own.setPolicies,
    connectorPolicies: own.connectorPolicies,
    trust,
  });
  return decision.action === 'always_run';
}
