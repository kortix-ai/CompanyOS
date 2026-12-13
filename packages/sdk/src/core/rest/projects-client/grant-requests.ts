import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** What can be asked for: an App, a connector, a secret, a workspace permission, a folder, or running an agent. */
export type GrantResourceType = 'app' | 'connector' | 'secret' | 'permission' | 'folder' | 'agent';

/** `use` for everything but a folder, which takes `read`, `write` or `manage`. */
export type GrantLevel = 'use' | 'read' | 'write' | 'manage';

/**
 * One request for access: a person or an agent that lacks a resource asks
 * for it, and whoever could grant it directly decides. An agent's request is
 * also an ask (`ask_id`, `grant:<id>`) in Review and on its session.
 */
export interface GrantRequest {
  request_id: string;
  /** `grant:<id>` for a request a session made; null for a person's own request. */
  ask_id: string | null;
  requester_type: 'agent' | 'user';
  agent_name: string | null;
  /** The person who asked for themselves, or who prompted the agent (a record only). */
  requester_user_id: string | null;
  session_id: string | null;
  resource_type: GrantResourceType;
  /** The App slug, connector slug, secret name, workspace action, `<drive id>:<path>`, or agent name. */
  resource_id: string;
  level: GrantLevel;
  reason: string | null;
  title: string;
  status: 'open' | 'allowed' | 'denied';
  asked_at: string;
  expires_at: string;
}

export interface GrantRequestDecision {
  ok: boolean;
  request_id: string;
  decision: 'allow' | 'deny';
  /** `granted`: in effect now. `held`: the config change waits for review. Null for a deny. */
  outcome: 'granted' | 'held' | null;
  delivery: string;
}

/**
 * Ask for access to one resource, as the caller (a person, or the agent whose
 * session token this is). Returns the open request; asking again for the same
 * thing returns the same one.
 */
export async function requestAccess(
  workspaceId: string,
  input: { resourceType: GrantResourceType; resourceId: string; level?: GrantLevel; reason?: string },
): Promise<GrantRequest> {
  return unwrap(
    await backendApi.post<GrantRequest>(`/workspaces/${workspaceId}/grant-requests`, {
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      level: input.level ?? 'use',
      ...(input.reason ? { reason: input.reason } : {}),
    }),
  );
}

/** The open requests of a workspace. An agent's own token sees only its own agent's. */
export async function listGrantRequests(workspaceId: string): Promise<{ requests: GrantRequest[] }> {
  return unwrap(await backendApi.get<{ requests: GrantRequest[] }>(`/workspaces/${workspaceId}/grant-requests`));
}

/**
 * Allow or deny a request, as a person. An allow grants it with your own
 * authority: when you may not grant it, this throws that refusal and the
 * request stays open for someone who may.
 */
export async function decideGrantRequest(
  workspaceId: string,
  requestId: string,
  decision: 'allow' | 'deny',
): Promise<GrantRequestDecision> {
  return unwrap(
    await backendApi.post<GrantRequestDecision>(`/workspaces/${workspaceId}/grant-requests/${encodeURIComponent(requestId)}/decide`, { decision }),
  );
}
