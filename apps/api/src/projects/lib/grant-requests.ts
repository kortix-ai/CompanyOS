/**
 * Access requests: one resource, one level, for a person or an agent.
 *
 * Every principal holds its own access. When a person or an agent lacks one,
 * it asks for it here instead of failing: `POST /workspaces/:id/grant-requests`
 * with the resource, the level and why. Whoever could grant it directly
 * decides it. An allow runs the exact route that grant goes through, with the
 * decider's own credential (`grantCallFor`), so "who may approve" is "who may
 * grant": the route's own checks decide (project.agent.write and the grant
 * ceiling for an agent's lists, manage on a path for a folder, and so on), a
 * change held for review stays held, and nothing here widens anyone.
 *
 * An agent's request shows as an ask (`grant:<id>`, ./session-asks.ts) in
 * Review and on the session a person opens, and the decision reaches the
 * agent as a message in the session that asked.
 *
 *   resource      agent requester                      person requester
 *   app           its `apps` list                      the App's access list
 *   connector     its `connectors` list                -
 *   secret        its `secrets` list                   -
 *   permission    its `kortix_permissions`             - (a role: ask an admin)
 *   folder        a Drive grant at the level           a Drive grant at the level
 *   agent         -                                    may run that agent
 */
import { accessGrantRequests, apps } from '@kortix/db';
import { and, desc, eq, inArray, isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../../shared/db';
import { requestInProcess } from '../../shared/in-process-caller';
import { askExpiresAt, pendingAskNotExpired } from './session-asks';

export const GRANT_RESOURCE_TYPES = ['app', 'connector', 'secret', 'permission', 'folder', 'agent'] as const;
export type GrantResourceType = (typeof GRANT_RESOURCE_TYPES)[number];
export const GRANT_LEVELS = ['use', 'read', 'write', 'manage'] as const;
export type GrantLevel = (typeof GRANT_LEVELS)[number];

export type GrantRequester =
  | { type: 'agent'; agentName: string; serviceAccountId: string | null; sessionId: string | null; surfaceSessionId: string | null; onBehalfOfUserId: string | null }
  /** A person for themselves; with a session when their My Kortix asked for them. */
  | { type: 'user'; userId: string; sessionId?: string | null; surfaceSessionId?: string | null };

export type GrantRequestRow = typeof accessGrantRequests.$inferSelect;

/** Which resources each requester may ask for, and at which levels. */
const ALLOWED: Record<'agent' | 'user', Partial<Record<GrantResourceType, readonly GrantLevel[]>>> = {
  agent: {
    app: ['use'],
    connector: ['use'],
    secret: ['use'],
    permission: ['use'],
    folder: ['read', 'write', 'manage'],
  },
  user: {
    app: ['use'],
    folder: ['read', 'write', 'manage'],
    agent: ['use'],
  },
};

/** Null when the request shape is one Kortix can grant; else why not. */
export function grantRequestShapeError(requesterType: 'agent' | 'user', resourceType: string, level: string, resourceId: string): string | null {
  if (!(GRANT_RESOURCE_TYPES as readonly string[]).includes(resourceType)) {
    return `resource_type must be one of ${GRANT_RESOURCE_TYPES.join(', ')}`;
  }
  const levels = ALLOWED[requesterType][resourceType as GrantResourceType];
  if (!levels) {
    return requesterType === 'user' && resourceType === 'permission'
      ? 'A person gets a workspace permission through a role: ask a workspace admin.'
      : `${requesterType === 'agent' ? 'An agent' : 'A person'} cannot request a ${resourceType}`;
  }
  if (!(levels as readonly string[]).includes(level)) return `level must be one of ${levels.join(', ')} for a ${resourceType}`;
  if (resourceType === 'folder' && !parseFolderResource(resourceId)) return 'A folder is `<drive id>:<path>`, the path starting with /';
  return null;
}

/** `<drive id>:/path` → its parts. */
export function parseFolderResource(resourceId: string): { driveId: string; path: string } | null {
  const at = resourceId.indexOf(':');
  if (at <= 0) return null;
  const driveId = resourceId.slice(0, at);
  const path = resourceId.slice(at + 1);
  return path.startsWith('/') ? { driveId, path } : null;
}

/**
 * Record a request, or return the open one that asks for the same thing (one
 * open request per requester, resource and level).
 */
export async function createGrantRequest(input: {
  accountId: string;
  projectId: string;
  requester: GrantRequester;
  resourceType: GrantResourceType;
  resourceId: string;
  level: GrantLevel;
  reason: string | null;
}): Promise<{ row: GrantRequestRow; created: boolean }> {
  const r = input.requester;
  const open = await db
    .select()
    .from(accessGrantRequests)
    .where(
      and(
        eq(accessGrantRequests.projectId, input.projectId),
        eq(accessGrantRequests.requesterType, r.type),
        r.type === 'agent' ? eq(accessGrantRequests.agentName, r.agentName) : eq(accessGrantRequests.requesterUserId, r.userId),
        eq(accessGrantRequests.resourceType, input.resourceType),
        eq(accessGrantRequests.resourceId, input.resourceId),
        eq(accessGrantRequests.level, input.level),
        isNull(accessGrantRequests.decidedAt),
        pendingAskNotExpired(accessGrantRequests.expiresAt),
      ),
    )
    .limit(1);
  if (open[0]) return { row: open[0], created: false };
  try {
    const [row] = await db
      .insert(accessGrantRequests)
      .values({
        accountId: input.accountId,
        projectId: input.projectId,
        requesterType: r.type,
        requesterUserId: r.type === 'agent' ? r.onBehalfOfUserId : r.userId,
        agentName: r.type === 'agent' ? r.agentName : null,
        serviceAccountId: r.type === 'agent' ? r.serviceAccountId : null,
        sessionId: r.sessionId ?? null,
        surfaceSessionId: r.surfaceSessionId ?? null,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        level: input.level,
        reason: input.reason,
        expiresAt: askExpiresAt(),
      })
      .returning();
    return { row: row!, created: true };
  } catch (error) {
    // An expired open row still holds the unique slot: close it and retry once.
    if ((error as { code?: string }).code !== '23505') throw error;
    await db
      .update(accessGrantRequests)
      .set({ decidedAt: sql`now()`, decision: 'deny', updatedAt: sql`now()` })
      .where(and(eq(accessGrantRequests.projectId, input.projectId), isNull(accessGrantRequests.decidedAt), sql`${accessGrantRequests.expiresAt} <= now()`));
    return createGrantRequest(input);
  }
}

export async function getGrantRequest(projectId: string, id: string): Promise<GrantRequestRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db
    .select()
    .from(accessGrantRequests)
    .where(and(eq(accessGrantRequests.projectId, projectId), eq(accessGrantRequests.id, id)))
    .limit(1);
  return row ?? null;
}

/** Open requests of a project, newest first. `sessionIds` keeps an agent's requests of those sessions. */
export async function listOpenGrantRequests(input: {
  projectId: string;
  sessionIds?: readonly string[];
  /** Only requests a session made: the ones an ask surfaces. */
  withSession?: boolean;
  limit: number;
  sessionFilter?: (column: AnyColumn) => SQL | undefined;
}): Promise<GrantRequestRow[]> {
  if (input.sessionIds && input.sessionIds.length === 0) return [];
  return db
    .select()
    .from(accessGrantRequests)
    .where(
      and(
        eq(accessGrantRequests.projectId, input.projectId),
        isNull(accessGrantRequests.decidedAt),
        pendingAskNotExpired(accessGrantRequests.expiresAt),
        input.withSession ? sql`${accessGrantRequests.sessionId} is not null` : undefined,
        input.sessionIds ? inArray(accessGrantRequests.sessionId, [...input.sessionIds]) : undefined,
        input.sessionFilter?.(accessGrantRequests.sessionId),
      ),
    )
    .orderBy(desc(accessGrantRequests.askedAt))
    .limit(input.limit);
}

/** Record a decision once. False: it was already decided. */
export async function recordGrantDecision(id: string, decision: 'allow' | 'deny', decidedBy: string): Promise<boolean> {
  const rows = await db
    .update(accessGrantRequests)
    .set({ decidedAt: sql`now()`, decision, decidedBy, updatedAt: sql`now()` })
    .where(and(eq(accessGrantRequests.id, id), isNull(accessGrantRequests.decidedAt)))
    .returning({ id: accessGrantRequests.id });
  return rows.length > 0;
}

/** One line for a list row: who wants what. */
export function grantRequestTitle(row: Pick<GrantRequestRow, 'requesterType' | 'agentName' | 'resourceType' | 'resourceId' | 'level'>): string {
  const who = row.requesterType === 'agent' ? `Agent ${row.agentName ?? ''}`.trim() : 'A person';
  const what = row.resourceType === 'folder' ? `${row.level} on ${parseFolderResource(row.resourceId)?.path ?? row.resourceId}` : `${row.resourceType} ${row.resourceId}`;
  return `${who} asks for ${what}`.slice(0, 200);
}

/** One route call that grants a request, as the person who approves it. */
export type GrantCall = { method: 'POST' | 'PUT' | 'GET'; path: string; body?: unknown };

/**
 * The call(s) an allow runs. An App a person asks for reads the App's access
 * first (`appAccess`), so its list is extended, never replaced.
 */
export async function grantCallFor(
  row: GrantRequestRow,
  readAppAccess: (appId: string) => Promise<{ mode: string; member_ids: string[]; group_ids: string[] } | null>,
): Promise<GrantCall | { error: string; code: string }> {
  const base = `/v1/workspaces/${row.projectId}`;
  const folder = row.resourceType === 'folder' ? parseFolderResource(row.resourceId) : null;
  if (row.requesterType === 'agent') {
    const agent = row.agentName ?? '';
    const kind = ({ app: 'apps', connector: 'connectors', secret: 'secrets', permission: 'kortix_permissions' } as const)[row.resourceType as 'app'];
    if (kind) return { method: 'POST', path: `${base}/agents/${encodeURIComponent(agent)}/grants`, body: { kind, item: row.resourceId } };
    if (folder) {
      return { method: 'PUT', path: `/v1/drives/${encodeURIComponent(folder.driveId)}/access`, body: { path: folder.path, principalType: 'agent', principalId: agent, level: row.level } };
    }
  } else {
    const person = row.requesterUserId ?? '';
    if (folder) {
      return { method: 'PUT', path: `/v1/drives/${encodeURIComponent(folder.driveId)}/access`, body: { path: folder.path, principalType: 'user', principalId: person, level: row.level } };
    }
    if (row.resourceType === 'agent') {
      return { method: 'POST', path: `${base}/resource-grants`, body: { resource_type: 'agent', resource_id: row.resourceId, principal_type: 'member', principal_id: person } };
    }
    if (row.resourceType === 'app') {
      const [app] = await db
        .select({ appId: apps.appId })
        .from(apps)
        .where(and(eq(apps.projectId, row.projectId), eq(apps.slug, row.resourceId), isNull(apps.deletedAt)))
        .limit(1);
      if (!app) return { error: `No App "${row.resourceId}" in this workspace`, code: 'grant_resource_not_found' };
      const access = await readAppAccess(app.appId);
      if (!access) return { error: 'You cannot change who opens this App', code: 'grant_not_allowed' };
      if (access.mode !== 'restricted') {
        return { error: `This App is ${access.mode}: make it restricted to add people one by one`, code: 'grant_app_mode' };
      }
      const members = [...new Set([...access.member_ids, person])];
      return { method: 'PUT', path: `${base}/apps/${app.appId}/access`, body: { mode: 'restricted', member_ids: members, group_ids: access.group_ids } };
    }
  }
  return { error: 'Kortix cannot grant this request', code: 'grant_unsupported' };
}

/** The message the agent reads when its request is decided. */
export function renderGrantDecision(row: GrantRequestRow, decision: 'allow' | 'deny', outcome: 'granted' | 'held' | null): string {
  const what = row.resourceType === 'folder' ? `${row.level} access to ${parseFolderResource(row.resourceId)?.path ?? row.resourceId}` : `the ${row.resourceType} ${row.resourceId}`;
  if (decision === 'deny') return `Your request for ${what} was denied. Do not retry it; tell the person what you could not do.`;
  if (outcome === 'held') return `Your request for ${what} was approved and waits for a config review before it takes effect.`;
  return `Your request for ${what} was approved. You have it now: retry what needed it.`;
}

/** What deciding a request did: the HTTP status to answer and its body. */
export type GrantDecision = { status: number; body: Record<string, unknown> };

/**
 * Decide `row` as the person whose credential `credentialHeaders` carries. An
 * allow runs the granting route in this process with that credential: the
 * route's own refusal (403, 404, 409) is the answer and the request stays
 * open. A deny is recorded at once. The asking session hears either.
 */
export async function decideGrantRequest(input: {
  row: GrantRequestRow;
  decision: 'allow' | 'deny';
  decidedBy: string;
  credentialHeaders: Record<string, string>;
  /** False: record only, wake no session. */
  deliver?: boolean;
}): Promise<GrantDecision> {
  const { row, decision } = input;
  if (row.decidedAt) return { status: 409, body: { error: 'This request was already decided', code: 'ALREADY_DECIDED' } };
  let outcome: 'granted' | 'held' | null = null;
  let granted: unknown = null;
  if (decision === 'allow') {
    const call = await grantCallFor(row, async (appId) => {
      const read = await routeCall({ method: 'GET', path: `/v1/workspaces/${row.projectId}/apps/${appId}/access` }, input.credentialHeaders);
      return read.status === 200 ? (read.body as { mode: string; member_ids: string[]; group_ids: string[] }) : null;
    });
    if ('error' in call) return { status: call.code === 'grant_resource_not_found' ? 404 : 409, body: call };
    const answer = await routeCall(call, input.credentialHeaders);
    if (answer.status !== 200 && answer.status !== 201 && answer.status !== 202) {
      // The granting route refused this person: they may not grant it. The request stays open for someone who may.
      return { status: answer.status, body: { ...(answer.body as Record<string, unknown>), request_id: row.id } };
    }
    outcome = answer.status === 202 ? 'held' : 'granted';
    granted = answer.body;
  }
  if (!(await recordGrantDecision(row.id, decision, input.decidedBy))) {
    return { status: 409, body: { error: 'This request was already decided', code: 'ALREADY_DECIDED' } };
  }
  const delivery = row.sessionId && input.deliver !== false ? await deliverDecision(row, decision, outcome, input.decidedBy) : 'none';
  return { status: 200, body: { ok: true, request_id: row.id, decision, outcome, delivery, grant: granted } };
}

/** Run one API route in this process with a person's credential. */
async function routeCall(call: GrantCall, credentialHeaders: Record<string, string>): Promise<{ status: number; body: unknown }> {
  // The request `app.request(call.path, …)` builds: every call path starts with `/v1/`.
  const response = await requestInProcess(new Request(`http://localhost${call.path}`, {
    method: call.method,
    headers: { ...credentialHeaders, ...(call.body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  }));
  const text = await response.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: text.slice(0, 500) };
  }
  return { status: response.status, body };
}

async function deliverDecision(row: GrantRequestRow, decision: 'allow' | 'deny', outcome: 'granted' | 'held' | null, decidedBy: string): Promise<string> {
  const { deliverThroughQueue } = await import('../session-lifecycle');
  const text = renderGrantDecision(row, decision, outcome);
  return deliverThroughQueue(
    {
      source: 'ui',
      idempotencyKey: `grant:${row.id}`,
      sessionId: row.sessionId!,
      text,
      parts: [{ type: 'text', text, synthetic: true }],
      userId: decidedBy,
      checkSenderAgent: true,
    },
    { wait: false },
  ).catch(() => 'failed' as const);
}
