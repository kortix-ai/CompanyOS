import { createHmac, timingSafeEqual } from 'node:crypto';
import { appAccessGrants, appAgentAccessGrants, apps, serviceAccounts, type AgentGrant } from '@kortix/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { resolveShareSubject, type SecretGrant, type ShareSubject } from '../connectors/share';
import { config } from '../config';
import { logger } from '../lib/logger';
import { requestMemo } from '../lib/request-context';
import { authorize, PROJECT_ACTIONS } from '../iam';
import { actingPrincipal, actorForToken, type Actor } from '../iam/actor';
import { agentMayOpenApp } from '../iam/agent-scope';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';
import { accountMembersAmong } from '../iam/membership-read';
import { groupRows } from '../iam/group-read';

export type AppAccessMode = 'private' | 'project' | 'restricted' | 'public' | 'password';
export type AppAccessTokenKind = 'kortix' | 'password';

export interface AppAccessPolicy {
  mode: AppAccessMode;
  revision: number;
  member_ids: string[];
  group_ids: string[];
  /**
   * The agents (their service account ids) on the restricted allow-list
   * (Drive-style Access Plan AD90): a session of one of them opens the App,
   * next to the agent's `apps:` YAML line.
   */
  agent_ids: string[];
  password_configured: boolean;
  /** What the gate tells this App about its viewer — see apps/viewer.ts. */
  viewer_token_scope: 'off' | 'identity' | 'api';
}

export type AppAccessPrincipalValidation =
  | { ok: true }
  | {
      ok: false;
      principalType: 'member' | 'group' | 'agent';
      principalId: string;
    };

interface AppAccessTokenPayload {
  v: 1;
  appId: string;
  kind: AppAccessTokenKind;
  userId?: string;
  /** Set only when `access-session` was asked by a browser session that passed
   *  the second factor. A viewer token minted from this cookie records it, and
   *  the API honors it in the App's account only. Absent = no MFA level. */
  aal?: 'aal2';
  sessionKind?: 'browser' | 'access_link';
  authTime?: number;
  /** An agent's link: the session token that asked for it. The gate judges
   *  that token's agent on every request, never `userId` as a person. */
  tid?: string;
  revision: number;
  exp: number;
}

export function appAccessCookieName(localHttp = false): string {
  return localHttp ? 'kortix_app_access' : '__Host-kortix_app_access';
}

export function appAccessSecret(): string {
  return process.env.KORTIX_APPS_ACCESS_SECRET || config.API_KEY_SECRET;
}

function signature(body: string, secret: string): string {
  return createHmac('sha256', secret).update('kortix-app-access:v1\0').update(body).digest('base64url');
}

export function createAppAccessToken(input: {
  appId: string;
  kind: AppAccessTokenKind;
  userId?: string;
  aal?: 'aal2';
  sessionKind?: 'browser' | 'access_link';
  authTime?: number;
  actingTokenId?: string;
  revision?: number;
  expiresAt: Date;
}, secret = appAccessSecret()): string {
  const payload: AppAccessTokenPayload = {
    v: 1,
    appId: input.appId,
    kind: input.kind,
    ...(input.userId ? { userId: input.userId } : {}),
    ...(input.aal === 'aal2' ? { aal: 'aal2' as const } : {}),
    sessionKind: input.sessionKind,
    authTime: input.authTime,
    ...(input.actingTokenId ? { tid: input.actingTokenId } : {}),
    revision: input.revision ?? 0,
    exp: Math.floor(input.expiresAt.getTime() / 1000),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${signature(body, secret)}`;
}

function equal(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyAppAccessToken(
  token: string,
  appId: string,
  secret = appAccessSecret(),
  now = new Date(),
): AppAccessTokenPayload | null {
  const [body, mac, extra] = token.split('.');
  if (!body || !mac || extra || !equal(mac, signature(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AppAccessTokenPayload;
    if (payload.v !== 1 || payload.appId !== appId || payload.exp <= Math.floor(now.getTime() / 1000)) return null;
    if (!['kortix', 'password'].includes(payload.kind)) return null;
    return payload;
  } catch {
    return null;
  }
}

/* ─── Apps as an agent resource (spec 2026-09-22 §2.5) ──────────────────────
 *
 * An agent-session credential (a `kortix_pat_` bound to a session, carrying the
 * running agent's grant) is judged as the AGENT, not as the human who launched
 * the session. A null grant (ungoverned project) keeps the human decision
 * (`appAccessibleToUser`).
 */

/**
 * Pure: may this agent session open the App? The §2.5 table.
 *
 * | mode                   | allowed when                                  |
 * | public                 | always                                        |
 * | project                | project.app.read effective for the agent      |
 * | restricted             | (slug ∈ grant.apps OR the agent made it OR    |
 * |                        | the allow-list names the agent, AD90)         |
 * |                        | AND project.app.read                          |
 * | private                | (slug ∈ grant.apps OR the agent made it)      |
 * |                        | AND project.app.read                          |
 * | password               | never                                         |
 *
 * A session a guest launched (AD88, Strix review 8): never `project` (an App
 * shared with the whole workspace does not reach a guest), and `restricted` or
 * `private` only while its agent stands in for the guest (`sessionStandsInFor`).
 */
export function agentAppAccessDecision(input: {
  mode: AppAccessMode;
  slug: string | null | undefined;
  grant: AgentGrant;
  /** `project.app.read` on the App's project, as the agent's effective authority. */
  appReadAllowed: boolean;
  /** The agent made the App: it opens it, as a person opens their own private App. */
  madeByAgent?: boolean;
  /** The restricted allow-list names the agent (AD90). The YAML `apps:` line still grants on its own. */
  sharedWithAgent?: boolean;
  /** The session's launcher is a guest (AD88): whether its agent stands in for them. Null: no guest. */
  guest?: { standsIn: boolean } | null;
}): boolean {
  if (input.mode === 'public') return true;
  if (!guestMayReachApp(input.mode, input.guest ?? null)) return false;
  switch (input.mode) {
    case 'project':
      return input.appReadAllowed;
    case 'restricted':
      return input.appReadAllowed && (input.madeByAgent === true || input.sharedWithAgent === true || agentMayOpenApp(input.grant, input.slug));
    case 'private':
      return input.appReadAllowed && (input.madeByAgent === true || agentMayOpenApp(input.grant, input.slug));
    default:
      return false;
  }
}

/**
 * The guest lines of {@link agentAppAccessDecision} alone (AD88): a guest's
 * agent session reaches a `public` App, and a `restricted` or `private` App
 * only while its agent stands in for the guest; never a `project` App. The
 * App list and one App read apply them as the gate does (Strix review 10).
 */
export function guestMayReachApp(mode: string, guest: { standsIn: boolean } | null): boolean {
  if (!guest || mode === 'public') return true;
  return guest.standsIn && mode !== 'project';
}

/** The agent-session credential the App gate resolved. */
export interface AppAgentSessionPrincipal {
  userId: string;
  actingTokenId: string;
  sessionId: string;
  /** The token's project binding. Must equal the App's project. */
  projectId: string | null;
  agentGrant: AgentGrant;
}

/**
 * The §2.5 decision with its one I/O input: `project.app.read` for the
 * agent. Same project only — an agent session never opens another project's
 * App, whatever its grant lists.
 *
 * SEAM: `authorize(actorForToken(...))` answers with the credential's current
 * authority. The IAM lane changes that actor so a flagged agent session
 * authorizes as the agent's service account; this call picks that up unchanged.
 */
export async function appAccessibleToAgentSession(
  app: { appId: string; accountId: string; projectId: string; accessMode: string; slug?: string | null; createdBy?: string | null },
  principal: AppAgentSessionPrincipal,
): Promise<boolean> {
  if (!principal.projectId || principal.projectId !== app.projectId) return false;
  const mode = app.accessMode as AppAccessMode;
  if (mode === 'public') return true;
  if (mode === 'password') return false;
  const actor = await actorForToken(principal.userId, app.accountId, principal.actingTokenId, {
    sessionId: principal.sessionId,
  });
  const verdict = await authorize(actor, PROJECT_ACTIONS.PROJECT_APP_READ, { type: 'project', id: app.projectId });
  return agentSessionMayOpenApp(app, { acting: actingPrincipal(actor), grant: principal.agentGrant, actor, appReadAllowed: verdict.allowed });
}

type AgentSessionApp = { appId: string; accountId: string; projectId: string; accessMode: string; slug?: string | null; createdBy?: string | null };

/**
 * {@link agentAppAccessDecision} for an agent session, with its inputs read
 * one way: the App gate ({@link appAccessibleToAgentSession}) and the sign-in
 * token route (./capability-routes.ts) both call it (Strix review 9).
 * - `madeByAgent`: the running agent's own service account made the App, never
 *   the one a switched session was minted for (Strix review 7). A session that
 *   acts as its person does not open every App that person made.
 * - `sharedWithAgent`: a restricted App's allow-list names the running agent (AD90).
 * - `guest`: the session's guest verdict (AD88, {@link sessionGuestOf}).
 * `acting`: the principal the session's token acts as (`actingPrincipal`).
 */
export async function agentSessionMayOpenApp(
  app: AgentSessionApp,
  session: { acting: { type: string; id: string }; grant: AgentGrant; actor: Actor; appReadAllowed: boolean },
): Promise<boolean> {
  const mode = app.accessMode as AppAccessMode;
  const agentId = await sessionAgentServiceAccount(app, session.grant.agent, session.acting);
  return agentAppAccessDecision({
    madeByAgent: session.acting.type === 'service_account' && agentId !== null && agentId === app.createdBy,
    sharedWithAgent: mode === 'restricted' && agentId !== null && (await loadAppAgentGrants(app.appId)).includes(agentId),
    mode,
    slug: app.slug,
    grant: session.grant,
    appReadAllowed: session.appReadAllowed,
    guest: await sessionGuestOf(session.actor, app, session.grant.agent),
  });
}

/** AD90: a restricted App's allow-list names the agent an agent session runs, so the session sees the App (./route-access.ts). */
export async function agentSessionListedOnApp(app: AgentSessionApp, grant: AgentGrant, acting: { type: string; id: string }): Promise<boolean> {
  return (await appsListingSessionAgent([app], grant, acting)).has(app.appId);
}

/**
 * AD90: of these Apps of ONE project, the restricted ones whose allow-list
 * names the agent an agent session runs. One read for the whole App list
 * (./space-apps.ts), so the list shows what one App read shows.
 */
export async function appsListingSessionAgent(
  rows: ReadonlyArray<{ appId: string; accountId: string; projectId: string; accessMode: string }>,
  grant: AgentGrant,
  acting: { type: string; id: string },
): Promise<Set<string>> {
  const restricted = rows.filter((row) => row.accessMode === 'restricted');
  if (!restricted[0]) return new Set();
  const agentId = await sessionAgentServiceAccount(restricted[0], grant.agent, acting);
  if (!agentId) return new Set();
  const listed = await db
    .select({ appId: appAgentAccessGrants.appId })
    .from(appAgentAccessGrants)
    .where(and(eq(appAgentAccessGrants.serviceAccountId, agentId), inArray(appAgentAccessGrants.appId, restricted.map((row) => row.appId))));
  return new Set(listed.map((row) => row.appId));
}

/**
 * The guest verdict of an agent session (AD88, Strix reviews 8 and 11): the
 * one guest predicate over its request chain (iam/authorize.ts
 * `guestChainOf`: the token's people, the session's creator, the people a
 * share, its Space or its channel names, up its starters). Null when no
 * guest stands in it, else whether the agent stands in for each of them (it
 * is shared with them by name; `guestVerdictOf`). The agent is its name, or
 * the service account of an ungoverned session that has no grant to name it.
 */
export async function sessionGuestOf(
  actor: Actor,
  app: { accountId: string; projectId: string },
  agent: string | { serviceAccountId: string } | null = null,
): Promise<{ standsIn: boolean; guest: string | null } | null> {
  const iam = await import('../iam/authorize');
  // Every session token, a `pat` bound to a session included (Strix review 13), with its binding's session.
  const token = await iam.sessionTokenChain(actor, app.projectId);
  if (!token?.chain.marked) return null;
  const which = agent === null ? { name: token.agentName } : typeof agent === 'string' ? { name: agent } : agent;
  const verdict = await iam.guestVerdictOf(token.chain, app.accountId, app.projectId, which);
  return { standsIn: !verdict.alone, guest: verdict.guest };
}

/**
 * AD88 (Strix review 13): what a session token that acts as its person (no agent identity: a `pat` bound to a
 * session) opens while a guest reaches the session: the guest lines, and only an App that guest sees too. The
 * person's own view never passes to the guest. A chain with no guest in it now opens only a `public` App.
 */
export async function personSessionMayReachApp(
  row: Parameters<typeof appVisibleToUser>[0],
  guest: { standsIn: boolean; guest: string | null } | null,
): Promise<boolean> {
  if (!guestMayReachApp(row.accessMode, guest)) return false;
  if (!guest || row.accessMode === 'public') return true;
  return guest.guest !== null && (await appVisibleToUser(row, guest.guest));
}

/**
 * The service account of the agent a session runs (AD90): the project's
 * active identity of the agent its grant names. A session that authorizes as
 * its agent counts only while its token's service account is that identity:
 * the token's account is fixed when it is minted, and an agent switch
 * rewrites only the grant (Strix review 7). Null for My Kortix, an agent with
 * no identity and a switched session: no allow-list row can name them.
 */
export async function sessionAgentServiceAccount(
  app: { accountId: string; projectId: string },
  agentName: string,
  acting: { type: string; id: string },
): Promise<string | null> {
  const { activeAgentServiceAccountId } = await import('../repositories/service-accounts');
  const running = await activeAgentServiceAccountId({ accountId: app.accountId, projectId: app.projectId, agentName });
  if (acting.type === 'service_account') return acting.id === running ? acting.id : null;
  return running;
}

/** The agents (service account ids) on an App's restricted allow-list (AD90). */
export async function loadAppAgentGrants(appId: string): Promise<string[]> {
  const rows = await db
    .select({ serviceAccountId: appAgentAccessGrants.serviceAccountId })
    .from(appAgentAccessGrants)
    .where(eq(appAgentAccessGrants.appId, appId));
  return rows.map((row) => row.serviceAccountId);
}

/**
 * Takes these agents (service account ids) off every App allow-list (AD90,
 * Strix review 3). The service account of an agent is kept for its name: a
 * removed agent's entries must go, and a new agent of a re-used name starts
 * with none. Each App that lost an entry bumps its access revision, which
 * signs its viewers out, as an allow-list change does.
 */
export async function removeAgentsFromAppAllowLists(projectId: string, serviceAccountIds: readonly string[]): Promise<void> {
  const ids = [...new Set(serviceAccountIds)];
  if (ids.length === 0) return;
  const appIds = await db.transaction(async (tx) => {
    const removed = await tx
      .delete(appAgentAccessGrants)
      .where(and(
        inArray(appAgentAccessGrants.serviceAccountId, ids),
        inArray(appAgentAccessGrants.appId, tx.select({ appId: apps.appId }).from(apps).where(eq(apps.projectId, projectId))),
      ))
      .returning({ appId: appAgentAccessGrants.appId });
    const lost = [...new Set(removed.map((row) => row.appId))];
    if (lost.length === 0) return lost;
    await tx.update(apps).set({ accessRevision: sql`${apps.accessRevision} + 1`, updatedAt: new Date() }).where(inArray(apps.appId, lost));
    return lost;
  });
  // Strix review 12: as an access-policy save, every viewer token these Apps hold dies now (the cookie is
  // revision-checked; a minted token is not). After the commit; a failed revoke is logged, the removal stands.
  if (appIds.length === 0) return;
  const { revokeAppViewerTokens } = await import('./viewer');
  for (const appId of appIds) {
    await revokeAppViewerTokens(appId).catch((error: unknown) => {
      logger.warn(`[apps] viewer-token revoke failed for ${appId} after an agent left its allow-list`, { error: String(error) });
    });
  }
}

/**
 * AD90 (Strix reviews 4 and 5): the allow-lists follow the agents the config
 * declares, on every save path (a git push, a config-volume save, a
 * `kortix.yaml` edit): the connector sync calls this with the declared names
 * whenever the config reads, also when it declares none. An entry whose agent
 * the config does not declare goes, so a later agent of that name starts on
 * no allow-list. A runtime agent (`build`, `plan`, …) counts only while
 * declared: an App lists it by its declaration. Only My Kortix, which no
 * config declares (the platform adds it), keeps its entry.
 */
export async function pruneUndeclaredAgentsFromAppAllowLists(projectId: string, declared: ReadonlySet<string>): Promise<void> {
  const { isMyKortixAgentName } = await import('@kortix/shared');
  const listed = await db
    .selectDistinct({ id: serviceAccounts.serviceAccountId, agentName: serviceAccounts.agentName })
    .from(appAgentAccessGrants)
    .innerJoin(apps, eq(apps.appId, appAgentAccessGrants.appId))
    .innerJoin(serviceAccounts, eq(serviceAccounts.serviceAccountId, appAgentAccessGrants.serviceAccountId))
    .where(and(eq(apps.projectId, projectId), sql`${serviceAccounts.agentName} is not null`));
  const gone = listed.filter(({ agentName }) => !declared.has(agentName!) && !isMyKortixAgentName(agentName!));
  await removeAgentsFromAppAllowLists(projectId, gone.map(({ id }) => id));
}

/* ─── Connector → App assertion ───────────────────────────────────────────────
 *
 * A connector built from an App's OpenAPI document puts the App's OWN key in
 * `Authorization` — which the gate reads as a Kortix credential, fails to
 * validate, and answers `401 app_auth_required`. When the connector gateway
 * calls an App of this deployment in the caller's own project, it adds this
 * assertion in `X-Kortix-App-Authorization` instead. It names the calling
 * session token, is bound to one App and one project, and lives ≤ 60 s. The
 * gate verifies it, loads that token (it must still be live), and decides as
 * for the token itself. It is signed in its own MAC domain, so an App access
 * cookie can never be replayed as one.
 */
export const APP_AGENT_ASSERTION_TTL_SECONDS = 60;
const APP_AGENT_ASSERTION_PREFIX = 'kortix_app_assertion';
/** Clock skew tolerated between the minting and the verifying replica. */
const APP_AGENT_ASSERTION_SKEW_SECONDS = 5;

interface AppAgentAssertionPayload {
  v: 1;
  appId: string;
  projectId: string;
  tokenId: string;
  exp: number;
}

function assertionSignature(body: string, secret: string): string {
  return createHmac('sha256', secret).update('kortix-app-agent-assertion:v1\0').update(body).digest('base64url');
}

export function isAppAgentAssertion(value: string): boolean {
  return value.startsWith(`${APP_AGENT_ASSERTION_PREFIX}.`);
}

export function createAppAgentAssertion(
  input: { appId: string; projectId: string; tokenId: string; expiresAt?: Date },
  secret = appAccessSecret(),
  now = new Date(),
): string {
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + APP_AGENT_ASSERTION_TTL_SECONDS * 1000);
  const payload: AppAgentAssertionPayload = {
    v: 1,
    appId: input.appId,
    projectId: input.projectId,
    tokenId: input.tokenId,
    exp: Math.floor(expiresAt.getTime() / 1000),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${APP_AGENT_ASSERTION_PREFIX}.${body}.${assertionSignature(body, secret)}`;
}

export function verifyAppAgentAssertion(
  value: string,
  expected: { appId: string; projectId: string },
  secret = appAccessSecret(),
  now = new Date(),
): { tokenId: string } | null {
  const [prefix, body, mac, extra] = value.split('.');
  if (prefix !== APP_AGENT_ASSERTION_PREFIX || !body || !mac || extra !== undefined) return null;
  if (!equal(mac, assertionSignature(body, secret))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AppAgentAssertionPayload;
    const nowSeconds = Math.floor(now.getTime() / 1000);
    if (payload.v !== 1) return null;
    if (payload.appId !== expected.appId || payload.projectId !== expected.projectId) return null;
    if (typeof payload.tokenId !== 'string' || !payload.tokenId) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
    if (payload.exp > nowSeconds + APP_AGENT_ASSERTION_TTL_SECONDS + APP_AGENT_ASSERTION_SKEW_SECONDS) return null;
    return { tokenId: payload.tokenId };
  } catch {
    return null;
  }
}

export function appAccessDecision(input: {
  mode: AppAccessMode;
  ownerId: string | null;
  grants: SecretGrant[];
  subject: ShareSubject | null;
}): boolean {
  if (input.mode === 'public') return true;
  if (!input.subject || input.mode === 'password') return false;
  if (input.ownerId && input.ownerId === input.subject.userId) return true;
  // AD88: an App shared with the whole workspace does not reach its guests.
  if (input.mode === 'project') return input.subject.guest !== true;
  if (input.mode === 'restricted') {
    return input.grants.some((grant) =>
      grant.principalType === 'member'
        ? grant.principalId === input.subject!.userId
        : input.subject!.groupIds.includes(grant.principalId),
    );
  }
  return false;
}

export async function loadAppAccessGrants(appId: string): Promise<SecretGrant[]> {
  const rows = await db.select({
    principalType: appAccessGrants.principalType,
    principalId: appAccessGrants.principalId,
  }).from(appAccessGrants).where(eq(appAccessGrants.appId, appId));
  return rows.map((row) => ({
    principalType: row.principalType as 'member' | 'group',
    principalId: row.principalId,
  }));
}

export async function serializeAppAccessPolicy(
  row: typeof apps.$inferSelect,
): Promise<AppAccessPolicy> {
  const [grants, agentIds] = row.accessMode === 'restricted'
    ? await Promise.all([loadAppAccessGrants(row.appId), loadAppAgentGrants(row.appId)])
    : [[], []];
  return {
    mode: row.accessMode as AppAccessMode,
    revision: row.accessRevision,
    member_ids: grants
      .filter((grant) => grant.principalType === 'member')
      .map((grant) => grant.principalId),
    group_ids: grants
      .filter((grant) => grant.principalType === 'group')
      .map((grant) => grant.principalId),
    agent_ids: agentIds,
    password_configured: Boolean(row.accessPasswordHash),
    viewer_token_scope: (row.viewerTokenScope ?? 'identity') as 'off' | 'identity' | 'api',
  };
}

/**
 * Reject restricted grants that point outside the App account, and an agent
 * (AD90) that is no active agent identity of the App's own project.
 */
export async function validateAppAccessPrincipals(
  accountId: string,
  input: { memberIds: string[]; groupIds: string[]; agentIds?: string[]; projectId?: string },
): Promise<AppAccessPrincipalValidation> {
  const memberIds = [...new Set(input.memberIds)];
  const groupIds = [...new Set(input.groupIds)];
  const agentIds = [...new Set(input.agentIds ?? [])];
  const [memberRows, groupRowList, agentRows] = await Promise.all([
    memberIds.length > 0 ? accountMembersAmong(accountId, memberIds) : [],
    groupIds.length > 0 ? groupRows({ accountId, groupIds }) : [],
    agentIds.length > 0 && input.projectId
      ? db
        .select({ id: serviceAccounts.serviceAccountId })
        .from(serviceAccounts)
        .where(and(
          eq(serviceAccounts.accountId, accountId),
          eq(serviceAccounts.projectId, input.projectId),
          eq(serviceAccounts.status, 'active'),
          sql`${serviceAccounts.agentName} is not null`,
          inArray(serviceAccounts.serviceAccountId, agentIds.filter((id) => isUuid(id))),
        ))
      : [],
  ]);
  const existingAgentIds = new Set(agentRows.map((row) => row.id));
  const missingAgentId = agentIds.find((id) => !existingAgentIds.has(id));
  if (missingAgentId) {
    return { ok: false, principalType: 'agent', principalId: missingAgentId };
  }
  const existingMemberIds = new Set(memberRows.map((row) => row.userId));
  const missingMemberId = memberIds.find((id) => !existingMemberIds.has(id));
  if (missingMemberId) {
    return { ok: false, principalType: 'member', principalId: missingMemberId };
  }
  const existingGroupIds = new Set(groupRowList.map((row) => row.groupId));
  const missingGroupId = groupIds.find((id) => !existingGroupIds.has(id));
  if (missingGroupId) {
    return { ok: false, principalType: 'group', principalId: missingGroupId };
  }
  return { ok: true };
}

export async function persistAppAccessPolicy(
  current: typeof apps.$inferSelect,
  input: {
    mode: AppAccessMode;
    memberIds?: string[];
    groupIds?: string[];
    /** AD90: agents (service account ids). Absent: the stored agent rows stay as they are. */
    agentIds?: string[];
    password?: string;
    viewerTokenScope?: 'off' | 'identity' | 'api';
  },
): Promise<typeof apps.$inferSelect> {
  const memberIds = [...new Set(input.memberIds ?? [])];
  const groupIds = [...new Set(input.groupIds ?? [])];
  const passwordHash = input.password
    ? await Bun.password.hash(input.password, { algorithm: 'argon2id' })
    : input.mode === 'password' ? current.accessPasswordHash : null;

  return db.transaction(async (tx) => {
    // The revision signs every viewer out: bump it only when who may view changes.
    // A redeploy repeats an unchanged policy, and that must keep viewers signed in.
    const stillRestricted = current.accessMode === 'restricted' && input.mode === 'restricted';
    const grants = stillRestricted
      ? await tx.select({ principalType: appAccessGrants.principalType, principalId: appAccessGrants.principalId })
        .from(appAccessGrants).where(eq(appAccessGrants.appId, current.appId))
      : [];
    const storedAgentIds = stillRestricted
      ? (await tx.select({ id: appAgentAccessGrants.serviceAccountId }).from(appAgentAccessGrants)
        .where(eq(appAgentAccessGrants.appId, current.appId))).map((row) => row.id)
      : [];
    // An older client sends no `agent_ids`: a restricted policy it saves keeps the agents already on it.
    const agentIds = [...new Set(input.agentIds ?? storedAgentIds)];
    const grantKey = (list: Array<{ principalType: string; principalId: string }>) =>
      list.map((grant) => `${grant.principalType}:${grant.principalId}`).sort().join(',');
    const changed = current.accessMode !== input.mode
      || Boolean(input.password)
      || (input.viewerTokenScope !== undefined && input.viewerTokenScope !== current.viewerTokenScope)
      || (input.mode === 'restricted' && grantKey(grants) !== grantKey([
        ...memberIds.map((principalId) => ({ principalType: 'member', principalId })),
        ...groupIds.map((principalId) => ({ principalType: 'group', principalId })),
      ]))
      || (input.mode === 'restricted' && [...storedAgentIds].sort().join(',') !== [...agentIds].sort().join(','));
    const [updated] = await tx.update(apps).set({
      accessMode: input.mode,
      accessPasswordHash: passwordHash,
      ...(input.viewerTokenScope ? { viewerTokenScope: input.viewerTokenScope } : {}),
      ...(changed ? { accessRevision: sql`${apps.accessRevision} + 1` } : {}),
      updatedAt: new Date(),
    }).where(and(
      eq(apps.appId, current.appId),
      eq(apps.projectId, current.projectId),
      isNull(apps.deletedAt),
    )).returning();
    if (!updated) throw new Error('App access update lost its target row');

    await tx.delete(appAccessGrants).where(eq(appAccessGrants.appId, current.appId));
    await tx.delete(appAgentAccessGrants).where(eq(appAgentAccessGrants.appId, current.appId));
    if (input.mode === 'restricted' && agentIds.length > 0) {
      await tx.insert(appAgentAccessGrants).values(agentIds.map((serviceAccountId) => ({ appId: current.appId, serviceAccountId })));
    }
    // AD90: a restricted App may name only agents, so the person and group rows can be none.
    if (input.mode === 'restricted' && memberIds.length + groupIds.length > 0) {
      await tx.insert(appAccessGrants).values([
        ...memberIds.map((principalId) => ({
          appId: current.appId,
          principalType: 'member' as const,
          principalId,
        })),
        ...groupIds.map((principalId) => ({
          appId: current.appId,
          principalType: 'group' as const,
          principalId,
        })),
      ]);
    }
    return updated;
  });
}

/**
 * The Actor for an App access check. Every caller already passed the account
 * MFA gate at its own level: the Apps routes authorize the request first, and
 * the App origin admits a cookie that `access-session` minted only after that.
 * Asked with no level, the gate refused every member of an account that
 * requires MFA except a super admin: their App card read "You do not have
 * access to preview this App" while the list showed it (2026-10-19). Same rule
 * as `memberMayReadProject` (secrets/account-resource.ts). A token caller is
 * unaffected: the gate skips tokens.
 */
function appCheckActor(userId: string, accountId: string, actingTokenId?: string) {
  return actorForToken(userId, accountId, actingTokenId, { ctx: { mfaAal: 'aal2' } });
}

export async function appAccessibleToUser(
  app: {
    appId: string;
    accountId: string;
    projectId: string;
    accessMode: string;
    createdBy: string | null;
  },
  userId: string,
  /**
   * The bearer token the caller presented, when there is one. Supplying it is
   * what makes `authorize` apply the credential's own limits — project binding
   * and agent grant — on top of the user's permissions. Omitted for browser
   * cookie/JWT callers, which carry no token scope.
   */
  actingTokenId?: string,
): Promise<boolean> {
  // The credential is part of the Actor: with an acting token id the engine
  // applies the token's own limits (project binding + agent grant) on top of
  // the user's role; without one (browser cookie/JWT, or the public-app proxy
  // with a resolved viewer id) the verdict is role-only.
  const projectAccess = await authorize(
    await appCheckActor(userId, app.accountId, actingTokenId),
    PROJECT_ACTIONS.PROJECT_READ,
    { type: 'project', id: app.projectId },
  );
  if (!projectAccess.allowed) return false;
  // AD88 (Strix review 13): a session token a guest reaches opens only what the guest lines open, a person's included.
  if (actingTokenId && !(await personSessionMayReachApp(app, await sessionGuestOf(await appCheckActor(userId, app.accountId, actingTokenId), app)))) return false;
  const subject = await resolveShareSubject(userId, { accountId: app.accountId, projectId: app.projectId });
  if (appAccessDecision({
    mode: app.accessMode as AppAccessMode,
    ownerId: app.createdBy,
    grants: app.accessMode === 'restricted' ? await loadAppAccessGrants(app.appId) : [],
    subject,
  })) {
    return true;
  }

  /*
   * A project manager may open what they can already see and delete.
   *
   * `appVisibleToSubject` hands managers every App in the project, deliberately
   * — "otherwise a private App becomes unmanageable the moment the member who
   * created it leaves". Opening was left out of that, which made the guarantee
   * half true: a manager could rename, resize, redeploy and DELETE an App they
   * were never allowed to look at. This is not a widening in practice either,
   * since the same manager can set the mode to `project` and open it a click
   * later; it removes the dance, not a boundary.
   *
   * It also un-strands the App that has no owner at all. `created_by` is null
   * for every App created before creators were recorded, and for any created
   * through a credential that carries no user — and `private` means "only the
   * creator". With nobody to match, the decision above can never return true,
   * so those Apps were listed to managers and openable by NOBODY, forever,
   * answering 403 to the only people who could have fixed them.
   */
  return projectManager(app.accountId, app.projectId, userId, actingTokenId);
}

/* ─── Team scoping — who on the team sees this App ────────────────────────────
 *
 * The same model sessions use (see connectors/share.ts `isSessionVisibleTo`):
 * an App is `private` to the member who made it, `restricted` to an allow-list
 * of members and groups, or visible to the whole project. Apps carry two extra
 * modes that only describe PUBLIC traffic — `public` and `password` — and both
 * are team-visible: a password protects the App's hostname from the internet,
 * it never hides the App from the teammates who operate it.
 *
 * Before this, `access_mode` governed public traffic only, so a private App was
 * still listed, renamed, resized, redeployed, and deleted by every project
 * member. The management plane now honors the same policy.
 */

/** Who a mode exposes the App to inside the team, before owner/manager. */
export type AppTeamScope = 'owner' | 'shared' | 'team';

export function appTeamScope(mode: AppAccessMode): AppTeamScope {
  if (mode === 'private') return 'owner';
  if (mode === 'restricted') return 'shared';
  return 'team';
}

/**
 * Pure: may this subject see and operate the App? The App's creator always can,
 * and so does a project manager — otherwise a private App becomes unmanageable
 * the moment the member who created it leaves the account.
 */
export function appVisibleToSubject(input: {
  mode: AppAccessMode;
  ownerId: string | null;
  grants: SecretGrant[];
  subject: ShareSubject;
  isProjectManager: boolean;
}): boolean {
  if (input.isProjectManager) return true;
  if (input.ownerId && input.ownerId === input.subject.userId) return true;
  switch (appTeamScope(input.mode)) {
    case 'team':
      // AD88: an App the whole team sees is not shared with a guest.
      return input.subject.guest !== true;
    case 'shared':
      return input.grants.some((grant) =>
        grant.principalType === 'member'
          ? grant.principalId === input.subject.userId
          : input.subject.groupIds.includes(grant.principalId),
      );
    case 'owner':
      return false;
  }
}

/** Bulk-load App grants → map appId → grants. Mirrors loadSessionGrants.
 *
 *  One read per distinct id set per request (`requestMemo`): the Apps list
 *  calls this back-to-back with the same restricted ids — once for the
 *  visibility filter, once for the openable set over the visible rows
 *  (appsOpenableByUser re-resolves what filterAppsVisibleToUser just
 *  resolved; KRTX-2341) — and the second call answered from the DB only to
 *  compute a second predicate over identical data. (When a restricted App is
 *  not visible to the caller the openable set's ids are a subset of the
 *  filter's — their own memo key, one honest extra read.) Sorted ids make the
 *  key independent of caller ordering. Request scope, not a TTL: every
 *  request still reads fresh, and no flow writes grants and re-reads them
 *  through this loader in the same request (the policy PUT route returns the
 *  row it built and re-serializes through the single-app `loadAppAccessGrants`,
 *  and `reconcileAccountIdentities` — the bulk grants write — does not
 *  re-read through this loader either). */
export async function loadAppAccessGrantsFor(
  appIds: string[],
): Promise<Map<string, SecretGrant[]>> {
  const key = `app-access-grants:${[...appIds].sort().join(',')}`;
  return requestMemo(key, async () => {
    const out = new Map<string, SecretGrant[]>();
    if (appIds.length === 0) return out;
    const rows = await db.select({
      appId: appAccessGrants.appId,
      principalType: appAccessGrants.principalType,
      principalId: appAccessGrants.principalId,
    }).from(appAccessGrants).where(inArray(appAccessGrants.appId, appIds));
    for (const row of rows) {
      const list = out.get(row.appId) ?? [];
      list.push({
        principalType: row.principalType as 'member' | 'group',
        principalId: row.principalId,
      });
      out.set(row.appId, list);
    }
    return out;
  });
}

interface TeamScopedApp {
  appId: string;
  accountId: string;
  projectId: string;
  accessMode: string;
  createdBy: string | null;
}

/** Is this user an App admin of the project (`project.app.admin`: the `admins` service access, like exec)? */
export async function isAppAdmin(app: { accountId: string; projectId: string }, userId: string): Promise<boolean> {
  const verdict = await authorize(
    await appCheckActor(userId, app.accountId),
    PROJECT_ACTIONS.PROJECT_APP_ADMIN,
    { type: 'project', id: app.projectId },
  );
  return verdict.allowed;
}

async function projectManager(
  accountId: string,
  projectId: string,
  userId: string,
  actingTokenId?: string,
): Promise<boolean> {
  const verdict = await authorize(
    await appCheckActor(userId, accountId, actingTokenId),
    PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE,
    { type: 'project', id: projectId },
  );
  return verdict.allowed;
}

/**
 * The subset of `rows` this user may see. One subject resolution, one manager
 * verdict, and one grant query for the whole page — never per App.
 */
export async function filterAppsVisibleToUser<T extends TeamScopedApp>(
  rows: T[],
  userId: string,
): Promise<T[]> {
  if (rows.length === 0) return [];
  const first = rows[0]!;
  const [subject, isProjectManager, grants] = await Promise.all([
    resolveShareSubject(userId, { accountId: first.accountId, projectId: first.projectId }),
    projectManager(first.accountId, first.projectId, userId),
    loadAppAccessGrantsFor(
      rows.filter((row) => row.accessMode === 'restricted').map((row) => row.appId),
    ),
  ]);
  return rows.filter((row) => appVisibleToSubject({
    mode: row.accessMode as AppAccessMode,
    ownerId: row.createdBy,
    grants: grants.get(row.appId) ?? [],
    subject,
    isProjectManager,
  }));
}

/** Single-App form of {@link filterAppsVisibleToUser}. */
export async function appVisibleToUser(app: TeamScopedApp, userId: string): Promise<boolean> {
  return (await filterAppsVisibleToUser([app], userId)).length === 1;
}

/**
 * Pure: may this subject OPEN the App, as opposed to merely see it listed?
 *
 * Deliberately the same shape as {@link appVisibleToSubject}, because the two
 * must not drift: an App that appears in someone's list and then refuses to
 * open is a dead card and a 403 in their console, and an App that opens for
 * someone who cannot see it is a leak. The invariant the tests hold is
 * `visible ⊇ openable` in the strict sense — anything openable is visible — and
 * in practice the two now agree for every mode.
 *
 * `public` and `password` short-circuit in the access-session route before any
 * per-user decision, so they are openable here even though `appAccessDecision`
 * answers false for `password` — that false means "the browser still owes a
 * password", not "this caller is refused".
 */
export function appOpenableToSubject(input: {
  mode: AppAccessMode;
  ownerId: string | null;
  grants: SecretGrant[];
  subject: ShareSubject;
  isProjectManager: boolean;
}): boolean {
  if (input.mode === 'public' || input.mode === 'password') return true;
  if (input.isProjectManager) return true;
  return appAccessDecision({
    mode: input.mode,
    ownerId: input.ownerId,
    grants: input.grants,
    subject: input.subject,
  });
}

/**
 * Which of `rows` this user may actually OPEN, as a set of App ids.
 *
 * Seeing an App and opening it are different verdicts, and the list needs both:
 * without this the client cannot tell them apart, so it optimistically mints an
 * access session for every card and collects a 403 per App it may only manage.
 * That is a console full of errors, a broken thumbnail, and no explanation of
 * why — for a state that is not an error at all.
 *
 * Batched on the same shape as {@link filterAppsVisibleToUser}: one subject
 * resolution, one manager verdict, one grant query for the whole page.
 */
export async function appsOpenableByUser<T extends TeamScopedApp>(
  rows: T[],
  userId: string,
): Promise<Set<string>> {
  const [first] = rows;
  if (!first) return new Set();
  const [subject, isProjectManager, grants] = await Promise.all([
    resolveShareSubject(userId, { accountId: first.accountId, projectId: first.projectId }),
    projectManager(first.accountId, first.projectId, userId),
    loadAppAccessGrantsFor(
      rows.filter((row) => row.accessMode === 'restricted').map((row) => row.appId),
    ),
  ]);
  const openable = new Set<string>();
  for (const row of rows) {
    const allowed = appOpenableToSubject({
      mode: row.accessMode as AppAccessMode,
      ownerId: row.createdBy,
      grants: grants.get(row.appId) ?? [],
      subject,
      isProjectManager,
    });
    if (allowed) openable.add(row.appId);
  }
  return openable;
}

/**
 * The access link `access-session` hands out. `aal` is the caller's own
 * second factor: set it only for a browser session at aal2, never for a token.
 */
export function appAccessSessionUrl(
  url: string,
  app: { appId: string; accessRevision: number },
  userId: string,
  now = new Date(),
  aal?: 'aal2',
  sessionKind: 'browser' | 'access_link' = 'access_link',
  /** An agent's link: its session token, judged again at the gate. */
  actingTokenId?: string,
): { url: string; expiresAt: Date } {
  const expiresAt = new Date(now.getTime() + 5 * 60_000);
  const token = createAppAccessToken({
    appId: app.appId,
    kind: 'kortix',
    userId,
    aal,
    sessionKind,
    actingTokenId,
    authTime: Math.floor(now.getTime() / 1000),
    revision: app.accessRevision,
    expiresAt,
  });
  const target = new URL(url);
  target.searchParams.set('__kortix_access', token);
  return { url: target.toString(), expiresAt };
}

/**
 * The App access cookie.
 *
 * `SameSite=None; Partitioned` in BOTH environments, which is not the obvious
 * choice and is the only one that works.
 *
 * Kortix embeds an App in an iframe on its own pages, and that iframe is always
 * cross-site: `kortix.com` (or a customer's console origin) framing
 * `*.apps.kortix.com`. A `SameSite=Lax` cookie is sent on a top-level
 * navigation and on nothing else — so the framed document authenticates via the
 * `?__kortix_access=` exchange in its URL and then every fetch it makes arrives
 * WITHOUT the cookie. The App renders and its first API call answers
 * `401 app_auth_required`.
 *
 * That is invisible for a static App and fatal for any App that talks to its
 * own API, which is most of the interesting ones. It read as "the App is
 * broken" rather than "the cookie policy forbids this", because the page in
 * front of you looked fine.
 *
 * `Partitioned` (CHIPS) is what makes `None` acceptable here: the cookie is
 * keyed to the embedding top-level site, so it is not a general-purpose
 * cross-site credential — it only exists inside the Kortix page that framed it,
 * and separately in a direct tab. The token itself is already App-scoped and
 * revision-checked, so a stolen cookie grants one App until its access policy
 * changes.
 *
 * `__Host-` requires Secure, `Path=/` and no `Domain`, all of which hold here.
 * The plain name is used only on local HTTP, where `__Host-` cannot be set.
 */
export function appAccessCookie(
  token: string,
  maxAgeSeconds = 8 * 60 * 60,
  localHttp = false,
): string {
  return `${appAccessCookieName(localHttp)}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`;
}

export function cookieValue(request: Request, name: string): string | null {
  for (const item of (request.headers.get('cookie') || '').split(';')) {
    const [key, ...value] = item.trim().split('=');
    if (key === name) return value.join('=') || null;
  }
  return null;
}
