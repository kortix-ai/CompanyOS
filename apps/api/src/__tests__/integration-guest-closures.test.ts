/**
 * Integration test (real Postgres, the real app): the guest role (Drive-style
 * Access Plan AD88) closes "everyone in the workspace" on every reader, and a
 * role change leaves no row that outranks the new rung. Strix findings 2, 3
 * and 4 of PR #14665.
 *
 * - Finding 2: the notification access check (`maySeeSessions`), which the
 *   notification fan-out, @mentions, Space posts and peer messages all ask,
 *   built its subject with no guest verdict. A session shared with the whole
 *   workspace reached a guest's inbox.
 * - Finding 3: the audit log text search (`auditSearchOpenToSql`) built the
 *   session list rule with no guest verdict.
 * - Finding 4: demoting a member to guest kept their direct `project:member`
 *   row, so they kept member access. Promotion removes a direct `guest` row.
 *   On a split_pending account each project keeps its reach at the new rung.
 *
 * Strix review 2 of the same PR:
 * - Finding 1: a Space shared with the workspace (`visibility: 'project'`)
 *   shared its sessions with a guest: the session list, one session read,
 *   the sandbox gate and the Space list. A private Space that names the guest
 *   stays open to them.
 * - Finding 2: a project member or manager role held through a team kept a
 *   demoted guest above the guest tier. A team's role now reads as the
 *   project guest tier for an account guest.
 *
 * Strix review 3 of the same PR:
 * - A custom role never lifts a guest: on the guest tier it grants only what
 *   the guest role grants, and the workspace role reads `guest`.
 * - A trigger run read by every member (`humans: members`) stays closed to a
 *   guest, in the list and on one read.
 * - A person-only secret subject with no agent (the colleague access check)
 *   gets the guest verdict, so a guest resolves no open value.
 *
 * B6 (#14667, AD97) beside AD88:
 * - A guest has no own secrets in a session: a value of theirs, or one named
 *   for them, adds nothing outside the agent's grant.
 * - A chat thread whose policy admits every workspace member who posts
 *   (`project_open`) admits no guest: the owner approves a guest by name.
 *
 * Strix review 7 of the same PR:
 * - A member demoted to guest keeps nothing through a session they started as
 *   a member: its agent stands in for a guest only while the guest may still
 *   run that agent (shared with them by name). The connector gate, the
 *   connection audience and the session's secret subject all ask.
 *
 * Strix review 8 of the same PR, the same rule on the paths review 7 missed:
 * - an account given to the session's agent (`agent_connector_access`);
 * - the approval preview of a call the session held;
 * - the session's secrets on a project with no `secret` grant, and on a
 *   session that is not private;
 * - a guest's session list through an agent that holds `project.session.list`;
 * - a chat launch with no agent picked (`default`).
 *
 * Every fixture is synthetic (`example.test`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountGroupMembers,
  accountGroups,
  accountMembers,
  auditEventsAll,
  bots,
  chatThreadParticipants,
  connectorConnections,
  connectors,
  projectSecrets,
  projectSessionConnectorBindings,
  projectSessionGrants,
  roleAssignments,
  projectSessionGroupMembers,
  projectSessionGroups,
  projectSessions,
  projectSpaceMembers,
  projectSpaces,
  projects,
  serviceAccounts,
  sessionSandboxes,
  sessionLifecycleCommands,
  sessionPeerMessages,
} from '@kortix/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { app } from '../index';
import { actorForToken, actorForUser, pendingPrincipalId } from '../iam/actor';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS } from '../iam/actions';
import { config } from '../config';
import { canSeeSpace } from '../shared/space-access';
import { spaceAccessFor } from '../projects/lib/space-viewer-access';
import { authorize, clearAuthorizeCaches, configAudienceOf, GUEST_CHAIN_ALLOWED, guestChainOf, guestInChain, listAccessible, markSessionGuestReachedByTurn, objectRuleFor, userIsGuestIn, workspaceRoleFor } from '../iam/authorize';
import { loadProjectSessionInventory } from '../projects/lib/session-list';
import { loadSessionForSharing, loadVisibleSession, sessionTokenMayMessage } from '../projects/lib/session-visibility';
import { canAccessSandboxSession } from '../shared/preview-ownership';
import type { ProjectRow } from '../projects/lib/serializers';
import { sessionIsPersonsAlone } from '../drives/session-reach';
import { configShareView } from '../projects/config-share';
import { connectorSecretBindings } from '../projects/lib/secret-writes';
import { listAssignments } from '../iam/assignments';
import { filterSessionRecipients, loadSessionAccessRows, mayPromptSessions, maySeeSessions } from '../notifications/access';
import { auditSearchOpenToSql } from '../projects/lib/private-work';
import { botFolderGrantsFor } from '../projects/lib/bots/memory';
import { sessionSharedThroughSpace } from '../projects/lib/session-group-viewer';
import { postIntoSpace } from '../projects/lib/space-posts';
import { encryptProjectSecret, listResolvedProjectSecrets, writeSharedProjectSecret } from '../projects/secrets';
import { ownSecretIdentifiers } from '../projects/lib/session-own-secrets';
import { ensureSlackThreadParticipant } from '../channels/slack/participants';
import { userMayLaunchAgent } from '../channels/scoped-agents';
import { createAccountToken } from '../repositories/account-tokens';
import { assignRole, convertPendingAssignments, SYSTEM_ACTOR } from '../iam/assignments';
import { loadConnectionAudience } from '../projects/lib/connection-audience';
import { loadSecretReach, secretAudienceSubject, setSecretAudience } from '../projects/lib/secret-audience';
import { resolveTokenPrincipal } from '../connectors/db-deps-principal';
import { resolveActiveConnectorConnection } from '../connectors/db-deps-rows';
import { approvalPreviewCaller } from '../connectors/approval-enrich-pending';
import { kortixAgentMcpUrl } from '../connectors/kortix-agent/host';
import { resolveSessionConnectorConnectionOutcome } from '../projects/lib/session-connector-bindings';
import { principalMayUseConnector } from '../connectors/principal-access';
import { resolveCallSubject } from '../connectors/share';
import { reachBeforeTurn } from '../projects/session-lifecycle/turn-reach';
import { bindSessionTurnIdentity } from '../projects/lib/on-behalf-of';
import { flushAuditEvents, recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';
import { ensureProjectDrive, planSessionDrives, sessionGroupOf, sessionPrivateChannelFolder, sessionSpaceFolder, setFolderGrant } from '../drives/service';
import { insertIntoView } from './helpers/compat-views';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const OWNER = crypto.randomUUID();
const CREATOR = crypto.randomUUID(); // member, creates the shared sessions
const MEMBER = crypto.randomUUID(); // member, named nowhere
const GUEST = crypto.randomUUID(); // account guest on the sole workspace
const DEMOTED = crypto.randomUUID(); // member with a direct project:member row
const LEGACY_OWNER = crypto.randomUUID();
const LEGACY_DEMOTED = crypto.randomUUID(); // member of a split_pending account, project:member on project A
const GROUPED = crypto.randomUUID(); // member whose team holds project:member on the sole workspace
const LEGACY_GROUPED = crypto.randomUUID(); // member of the split_pending account, project:manager through a team
const CUSTOMED = crypto.randomUUID(); // member with a custom project role that manages members and creates
const LEGACY_WIDE = crypto.randomUUID(); // member of the split_pending account, project:member on project A, holds ACCOUNT_WIDE_ROLE
const LEGACY_PROJECT_GUEST = crypto.randomUUID(); // member of the split_pending account, project:guest on project B, holds ACCOUNT_WIDE_ROLE
const STALE = crypto.randomUUID(); // member who starts a worker session, then is demoted to guest (Strix review 7)
const USERS = [OWNER, CREATOR, MEMBER, GUEST, DEMOTED, LEGACY_OWNER, LEGACY_DEMOTED, GROUPED, LEGACY_GROUPED, CUSTOMED, LEGACY_WIDE, LEGACY_PROJECT_GUEST, STALE];
const CUSTOM_ROLE = crypto.randomUUID();
const ACCOUNT_WIDE_ROLE = crypto.randomUUID(); // an account-scoped custom role with project.read and project.trigger.update, on the split_pending account
const CUSTOM_ACTIONS = ['project.members.manage', 'project.agent.create', 'project.connector.create', 'project.read'];
const TEAM = crypto.randomUUID();
const LEGACY_TEAM = crypto.randomUUID();

let sole: SeededProject;
let legacyA: SeededProject;
let legacyB: SeededProject;
const ids = { shared: crypto.randomUUID(), named: crypto.randomUUID(), own: crypto.randomUUID() };
// Strix review 2, finding 1: a Space shared with the workspace, and a private Space that names the guest.
const SPACE_OPEN = crypto.randomUUID();
const SPACE_NAMED = crypto.randomUUID();
const inSpace = { open: crypto.randomUUID(), named: crypto.randomUUID() };
// Strix review 3: a trigger run whose readers are every member of the workspace.
const TRIGGER_RUN = crypto.randomUUID();
// Strix review 4: a Bot shared with the whole workspace.
const WORKSPACE_BOT = crypto.randomUUID();
let guestKey = '';
let memberKey = '';
const WORD = `wombat${crypto.randomUUID().slice(0, 6)}`;
let ownerKey = '';
let legacyOwnerKey = '';

/** A team of the account that holds the system project role `key` on `projectId`, with `userId` in it. */
async function teamWithProjectRole(accountId: string, projectId: string, groupId: string, userId: string, key: 'member' | 'manager') {
  await db.insert(accountGroups).values({ groupId, accountId, name: 'Synthetic team' });
  await db.insert(accountGroupMembers).values({ groupId, userId });
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    select ${accountId}::uuid, 'group', ${groupId}::uuid, role_id, 'project', ${projectId}::uuid
      from kortix.roles where account_id is null and scope_type = 'project' and key = ${key}`);
}

async function grantProjectRole(accountId: string, projectId: string, userId: string, key: 'member' | 'guest') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    select ${accountId}::uuid, 'user', ${userId}::uuid, role_id, 'project', ${projectId}::uuid
      from kortix.roles where account_id is null and scope_type = 'project' and key = ${key}`);
}

/** The person's direct system project role keys, per project. */
async function directProjectRoles(accountId: string, userId: string): Promise<Record<string, string[]>> {
  const rows = await listAssignments({ accountId, principal: { type: 'user', id: userId }, scopeType: 'project' });
  const out: Record<string, string[]> = {};
  for (const row of rows) {
    if (!row.roleIsSystem || row.objectType !== null || !row.scopeId) continue;
    (out[row.scopeId] ??= []).push(row.roleKey);
  }
  for (const keys of Object.values(out)) keys.sort();
  return out;
}

async function setRole(key: string, accountId: string, userId: string, role: string) {
  // AD88: the guest role is written only where `path_access` is on (iam/guest-role.ts). An operator turns it on for
  // the change; the suite's other rules run with it off, as before.
  const restore = await pathAccessOn(accountId);
  try {
    const res = await app.request(`/v1/accounts/${accountId}/members/${userId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ role }),
    });
    return res.status;
  } finally {
    await restore();
    clearAuthorizeCaches();
  }
}

/** Turns `path_access` on in every project of `accountId`; the returned function puts each one's metadata back. */
async function pathAccessOn(accountId: string): Promise<() => Promise<void>> {
  const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS, platinum: config.PLATINUM_API_KEY };
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  config.PLATINUM_API_KEY ||= 'synthetic-platinum-key';
  const rows = await db.select({ projectId: projects.projectId, metadata: projects.metadata }).from(projects).where(eq(projects.accountId, accountId));
  for (const row of rows) {
    const metadata = (row.metadata ?? {}) as { experimental?: Record<string, unknown> };
    await db
      .update(projects)
      .set({ metadata: { ...metadata, experimental: { ...(metadata.experimental ?? {}), config_volume: true, path_access: true } } })
      .where(eq(projects.projectId, row.projectId));
  }
  return async () => {
    for (const row of rows) await db.update(projects).set({ metadata: row.metadata as never }).where(eq(projects.projectId, row.projectId));
    Object.assign(config, { KORTIX_CONFIG_VOLUMES: saved.configVolumes, KORTIX_PATH_ACCESS: saved.pathAccess, PLATINUM_API_KEY: saved.platinum });
  };
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-guest-closures');
  sole = await seedProject('guest-closures', { metadata: { experimental: { session_groups: true, kortix_v2_ux: true } } });
  legacyA = await seedProject('guest-closures-legacy-a');
  legacyB = await seedProject('guest-closures-legacy-b', { accountId: legacyA.account_id });
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${id}::uuid, ${`guest-closures-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: sole.account_id, accountRole: 'owner' as const },
    { userId: CREATOR, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: MEMBER, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: GUEST, accountId: sole.account_id, accountRole: 'guest' as const },
    { userId: DEMOTED, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: STALE, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: LEGACY_OWNER, accountId: legacyA.account_id, accountRole: 'owner' as const },
    { userId: LEGACY_DEMOTED, accountId: legacyA.account_id, accountRole: 'member' as const },
    { userId: GROUPED, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: LEGACY_GROUPED, accountId: legacyA.account_id, accountRole: 'member' as const },
    { userId: CUSTOMED, accountId: sole.account_id, accountRole: 'member' as const },
    { userId: LEGACY_WIDE, accountId: legacyA.account_id, accountRole: 'member' as const },
    { userId: LEGACY_PROJECT_GUEST, accountId: legacyA.account_id, accountRole: 'member' as const },
  ]);
  await grantProjectRole(legacyA.account_id, legacyA.project_id, LEGACY_WIDE, 'member');
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${ACCOUNT_WIDE_ROLE}::uuid, ${legacyA.account_id}::uuid, ${`reader-${ACCOUNT_WIDE_ROLE.slice(0, 8)}`}, 'Synthetic account reader', 'account', false)`);
  await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${ACCOUNT_WIDE_ROLE}::uuid, 'project.read'), (${ACCOUNT_WIDE_ROLE}::uuid, 'project.trigger.update')`);
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${legacyA.account_id}::uuid, 'user', ${LEGACY_WIDE}::uuid, ${ACCOUNT_WIDE_ROLE}::uuid, 'account', null),
           (${legacyA.account_id}::uuid, 'user', ${LEGACY_PROJECT_GUEST}::uuid, ${ACCOUNT_WIDE_ROLE}::uuid, 'account', null)`);
  await grantProjectRole(legacyA.account_id, legacyB.project_id, LEGACY_PROJECT_GUEST, 'guest');
  await db.execute(sql`
    insert into kortix.roles (role_id, account_id, key, name, scope_type, is_system)
    values (${CUSTOM_ROLE}::uuid, ${sole.account_id}::uuid, ${`people-${CUSTOM_ROLE.slice(0, 8)}`}, 'Synthetic people role', 'project', false)`);
  for (const action of CUSTOM_ACTIONS) {
    await db.execute(sql`insert into kortix.role_permissions (role_id, action) values (${CUSTOM_ROLE}::uuid, ${action})`);
  }
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${sole.account_id}::uuid, 'user', ${CUSTOMED}::uuid, ${CUSTOM_ROLE}::uuid, 'project', ${sole.project_id}::uuid)`);
  await teamWithProjectRole(sole.account_id, sole.project_id, TEAM, GROUPED, 'member');
  await teamWithProjectRole(legacyA.account_id, legacyA.project_id, LEGACY_TEAM, LEGACY_GROUPED, 'manager');
  await grantProjectRole(sole.account_id, sole.project_id, DEMOTED, 'member');
  await grantProjectRole(legacyA.account_id, legacyA.project_id, LEGACY_DEMOTED, 'member');

  const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: CREATOR };
  await db.insert(projectSessions).values([
    { ...base, sessionId: ids.shared, branchName: ids.shared, visibility: 'project', metadata: { name: `${WORD} launch plan` } },
    { ...base, sessionId: ids.named, branchName: ids.named, visibility: 'restricted' },
    { ...base, createdBy: GUEST, sessionId: ids.own, branchName: ids.own, visibility: 'private' },
  ]);
  await db.insert(projectSessionGrants).values({ sessionId: ids.named, principalType: 'member', principalId: GUEST });
  const space = { accountId: sole.account_id, projectId: sole.project_id, createdBy: CREATOR };
  await db.insert(projectSessionGroups).values([
    { ...space, groupId: SPACE_OPEN, name: 'Synthetic open space', position: 0, visibility: 'project' },
    { ...space, groupId: SPACE_NAMED, name: 'Synthetic named space', position: 1, visibility: 'private' },
  ]);
  await db.insert(projectSessionGroupMembers).values({ groupId: SPACE_NAMED, userId: GUEST, addedBy: CREATOR });
  await db.insert(bots).values({ botId: WORKSPACE_BOT, projectId: sole.project_id, name: 'Synthetic team bot', ownerUserId: CREATOR, visibility: 'workspace' });
  await db.insert(projectSessions).values([
    { ...base, sessionId: inSpace.open, branchName: inSpace.open, visibility: 'private', groupId: SPACE_OPEN },
    { ...base, sessionId: inSpace.named, branchName: inSpace.named, visibility: 'private', groupId: SPACE_NAMED },
    {
      ...base,
      sessionId: TRIGGER_RUN,
      branchName: TRIGGER_RUN,
      visibility: 'private',
      status: 'stopped',
      metadata: { source: 'trigger:cron', trigger_kind: 'git', trigger_slug: 'synthetic-nightly', trigger_session_readers: { humans: 'members', agents: [] } },
    },
  ]);
  for (const sessionId of [ids.shared, ids.named]) {
    await recordAuditEvent({
      accountId: sole.account_id,
      projectId: sole.project_id,
      sessionId,
      actorType: 'agent',
      action: 'agent.tool.bash',
      resourceType: 'agent_event',
      resourceId: crypto.randomUUID(),
      inputSummary: { path: `/work/${WORD}.md` },
    } as never);
  }
  await flushAuditEvents({ waitMs: 2_000 });
  // A runtime value open to everyone in the workspace (no audience): a guest must not reach it.
  await writeSharedProjectSecret({ projectId: sole.project_id, name: 'SYNTHETIC_OPEN_KEY', value: 'synthetic-open' });
  ownerKey = (await createAccountToken({ accountId: sole.account_id, userId: OWNER, name: 'guest-closures-owner', agentGrant: null as never })).secretKey;
  legacyOwnerKey = (await createAccountToken({ accountId: legacyA.account_id, userId: LEGACY_OWNER, name: 'guest-closures-legacy', agentGrant: null as never })).secretKey;
  guestKey = (await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, name: 'guest-closures-guest' })).secretKey;
  memberKey = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, name: 'guest-closures-member' })).secretKey;
  clearAuthorizeCaches();
}, 60_000);

afterAll(async () => {
  if (!sole) return;
  await db.delete(projectSessions).where(eq(projectSessions.accountId, sole.account_id));
  await db.delete(projectSessionGroups).where(eq(projectSessionGroups.projectId, sole.project_id));
  await db.delete(bots).where(eq(bots.projectId, sole.project_id));
  await db.execute(sql`delete from kortix.role_assignments where principal_type = 'group' and principal_id in (${TEAM}::uuid, ${LEGACY_TEAM}::uuid)`);
  await db.execute(sql`delete from kortix.role_assignments where role_id = ${CUSTOM_ROLE}::uuid`);
  await db.execute(sql`delete from kortix.role_permissions where role_id = ${CUSTOM_ROLE}::uuid`);
  await db.execute(sql`delete from kortix.roles where role_id = ${CUSTOM_ROLE}::uuid`);
  await db.execute(sql`delete from kortix.role_assignments where role_id = ${ACCOUNT_WIDE_ROLE}::uuid`);
  await db.execute(sql`delete from kortix.role_permissions where role_id = ${ACCOUNT_WIDE_ROLE}::uuid`);
  await db.execute(sql`delete from kortix.roles where role_id = ${ACCOUNT_WIDE_ROLE}::uuid`);
  await db.delete(accountGroupMembers).where(inArray(accountGroupMembers.groupId, [TEAM, LEGACY_TEAM]));
  await db.delete(accountGroups).where(inArray(accountGroups.groupId, [TEAM, LEGACY_TEAM]));
  await db.delete(serviceAccounts).where(eq(serviceAccounts.projectId, sole.project_id));
  await removeSeeded([sole, legacyB, legacyA]);
  await db.execute(sql`delete from auth.users where id in (${sql.join(USERS.map((id) => sql`${id}::uuid`), sql`, `)})`);
});

describe('notification access closes the workspace audience to a guest (finding 2)', () => {
  test('the subject knows the guest: userIsGuestIn answers true for the guest, false for a member', async () => {
    expect(await userIsGuestIn(GUEST, sole.account_id, sole.project_id)).toBe(true);
    expect(await userIsGuestIn(MEMBER, sole.account_id, sole.project_id)).toBe(false);
  });

  test('maySeeSessions: a member sees the shared session; a guest sees only the session named to them and their own', async () => {
    const rows = [...(await loadSessionAccessRows(Object.values(ids))).values()];
    expect((await maySeeSessions(MEMBER, rows)).has(ids.shared)).toBe(true);
    const seen = await maySeeSessions(GUEST, rows);
    expect([...seen].sort()).toEqual([ids.named, ids.own].sort());
  });

  test('the notification fan-out (filterSessionRecipients) drops the guest for the shared session', async () => {
    const shared = (await loadSessionAccessRows([ids.shared])).get(ids.shared)!;
    expect(await filterSessionRecipients(shared, [MEMBER, GUEST])).toEqual([MEMBER]);
  });

  test('peer messages and prompts (mayPromptSessions): the guest prompts no session shared with everyone', async () => {
    expect((await mayPromptSessions(GUEST, sole.account_id, [ids.shared])).has(ids.shared)).toBe(false);
    expect((await mayPromptSessions(MEMBER, sole.account_id, [ids.shared])).has(ids.shared)).toBe(true);
  });
});

describe('a Space shared with the workspace shares nothing with a guest (Strix review 2, finding 1)', () => {
  const get = async (key: string, path: string) => {
    const res = await app.request(`/v1/projects/${sole.project_id}${path}`, { headers: { Authorization: `Bearer ${key}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const listedSessions = async (key: string) => {
    const res = await get(key, '/sessions');
    expect(res.status).toBe(200);
    const rows: any[] = Array.isArray(res.body) ? res.body : (res.body?.sessions ?? res.body?.items ?? []);
    return new Set(rows.map((row) => row.session_id ?? row.id));
  };
  const listedSpaces = async (key: string) => {
    const res = await get(key, '/session-groups');
    expect(res.status).toBe(200);
    const rows: any[] = Array.isArray(res.body) ? res.body : (res.body?.groups ?? []);
    return new Set(rows.map((row) => row.group_id ?? row.id));
  };

  test('the session list: a member lists both Space sessions; a guest lists only the session of the Space that names them', async () => {
    const member = await listedSessions(memberKey);
    expect(member.has(inSpace.open)).toBe(true);
    const guest = await listedSessions(guestKey);
    expect(guest.has(inSpace.open)).toBe(false);
    expect(guest.has(inSpace.named)).toBe(true);
  });

  test('one session read: the guest gets 404 for the open Space session and 200 for the named one', async () => {
    expect((await get(memberKey, `/sessions/${inSpace.open}`)).status).toBe(200);
    expect((await get(guestKey, `/sessions/${inSpace.open}`)).status).toBe(404);
    expect((await get(guestKey, `/sessions/${inSpace.named}`)).status).toBe(200);
  });

  test('the sandbox, channel and delivery gate (sessionSharedThroughSpace) refuses the guest the open Space session', async () => {
    expect(await sessionSharedThroughSpace(sole.project_id, MEMBER, inSpace.open, null)).toBe(true);
    expect(await sessionSharedThroughSpace(sole.project_id, GUEST, inSpace.open, null)).toBe(false);
    expect(await sessionSharedThroughSpace(sole.project_id, GUEST, inSpace.named, null)).toBe(true);
  });

  test("Strix review 15: a member's session token a guest reached opens no session of the open Space through the same gate", async () => {
    const reached = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: reached, branchName: reached, accountId: sole.account_id, projectId: sole.project_id, metadata: {}, createdBy: MEMBER, agentName: 'worker', visibility: 'restricted' as const });
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    try {
      // The member's own credential: the open Space shares the session. Bound to the session the guest reached: no.
      expect(await sessionSharedThroughSpace(sole.project_id, MEMBER, inSpace.open, null)).toBe(true);
      expect(await sessionSharedThroughSpace(sole.project_id, MEMBER, inSpace.open, reached)).toBe(false);
      expect(await sessionSharedThroughSpace(sole.project_id, MEMBER, inSpace.named, reached)).toBe(true);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
    }
  });

  test('the Space list and a Space edit: the guest sees only the Space that names them, and edits no other', async () => {
    const member = await listedSpaces(memberKey);
    expect(member.has(SPACE_OPEN)).toBe(true);
    const guest = await listedSpaces(guestKey);
    expect(guest.has(SPACE_OPEN)).toBe(false);
    expect(guest.has(SPACE_NAMED)).toBe(true);
    const rename = await app.request(`/v1/projects/${sole.project_id}/session-groups/${SPACE_OPEN}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${guestKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed by a guest' }),
    });
    expect(rename.status).toBe(404);
  });

  test('Strix review 16: a guest creates no Space and changes none that names them: create, rename, tabs, order, filing → 403 guest_read_only; a member renames', async () => {
    const send = async (key: string, method: string, path: string, body: unknown) => {
      const res = await app.request(`/v1/projects/${sole.project_id}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json().catch(() => null)) as { code?: string } | null };
    };
    const before = (await db.select({ name: projectSessionGroups.name }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE_NAMED)))[0]!.name;
    const created = await send(guestKey, 'POST', '/session-groups', { name: 'Made by a guest' });
    expect({ status: created.status, code: created.body?.code }).toEqual({ status: 403, code: 'guest_read_only' });
    expect((await db.select().from(projectSessionGroups).where(and(eq(projectSessionGroups.projectId, sole.project_id), eq(projectSessionGroups.name, 'Made by a guest')))).length).toBe(0);
    const renamed = await send(guestKey, 'PATCH', `/session-groups/${SPACE_NAMED}`, { name: 'Renamed by a guest' });
    expect({ status: renamed.status, code: renamed.body?.code }).toEqual({ status: 403, code: 'guest_read_only' });
    const tabs = await send(guestKey, 'PUT', `/session-groups/${SPACE_NAMED}/tabs`, { tabs: [] });
    expect({ status: tabs.status, code: tabs.body?.code }).toEqual({ status: 403, code: 'guest_read_only' });
    const order = await send(guestKey, 'PUT', '/session-groups/order', { group_ids: [SPACE_NAMED] });
    expect({ status: order.status, code: order.body?.code }).toEqual({ status: 403, code: 'guest_read_only' });
    // Their own private session filed into the Space that names them: also a change to the Space.
    const filed = await send(guestKey, 'PUT', `/sessions/${ids.own}/group`, { group_id: SPACE_NAMED });
    expect({ status: filed.status, code: filed.body?.code }).toEqual({ status: 403, code: 'guest_read_only' });
    expect((await db.select({ groupId: projectSessions.groupId }).from(projectSessions).where(eq(projectSessions.sessionId, ids.own)))[0]!.groupId).toBeNull();
    expect((await db.select({ name: projectSessionGroups.name }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE_NAMED)))[0]!.name).toBe(before);
    // A member who sees a Space still renames it, and puts the name back.
    const open = (await db.select({ name: projectSessionGroups.name }).from(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE_OPEN)))[0]!.name;
    expect((await send(memberKey, 'PATCH', `/session-groups/${SPACE_OPEN}`, { name: 'Renamed by a member' })).status).toBe(200);
    expect((await send(memberKey, 'PATCH', `/session-groups/${SPACE_OPEN}`, { name: open })).status).toBe(200);
  });
});

describe('a trigger run read by every member stays closed to a guest (Strix review 3)', () => {
  const get = async (key: string, path: string) => {
    const res = await app.request(`/v1/projects/${sole.project_id}${path}`, { headers: { Authorization: `Bearer ${key}` } });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const listed = async (key: string) => {
    const res = await get(key, '/sessions');
    expect(res.status).toBe(200);
    const rows: any[] = Array.isArray(res.body) ? res.body : (res.body?.sessions ?? res.body?.items ?? []);
    return new Set(rows.map((row) => row.session_id ?? row.id));
  };

  test('a member lists and reads the trigger run; a guest neither lists nor reads it', async () => {
    expect((await listed(memberKey)).has(TRIGGER_RUN)).toBe(true);
    expect((await get(memberKey, `/sessions/${TRIGGER_RUN}`)).status).toBe(200);
    expect((await listed(guestKey)).has(TRIGGER_RUN)).toBe(false);
    expect((await get(guestKey, `/sessions/${TRIGGER_RUN}`)).status).toBe(404);
  });
});

describe('a person-only secret subject with no agent gets the guest verdict (Strix review 3)', () => {
  // The colleague access check resolves `{ personId, agentId: null }` and names what it found in its 404.
  const names = async (personId: string) =>
    (await listResolvedProjectSecrets(sole.project_id, personId, { personId, agentId: null })).map((secret) => secret.identifier);

  test('a member resolves the open value; a guest does not', async () => {
    expect(await names(MEMBER)).toContain('SYNTHETIC_OPEN_KEY');
    expect(await names(GUEST)).not.toContain('SYNTHETIC_OPEN_KEY');
  });
});

describe('B6 beside AD88: a guest has no own secrets and joins no thread session open to every member', () => {
  test('a value of their own outside the agent grant: the member\'s counts as theirs, the guest\'s does not', async () => {
    const own = (userId: string) => ({ projectId: sole.project_id, identifier: 'SYNTHETIC_OWN_KEY', name: 'SYNTHETIC_OWN_KEY', ownerUserId: userId, valueEnc: encryptProjectSecret(sole.project_id, 'synthetic-own') });
    await db.insert(projectSecrets).values([own(MEMBER), own(GUEST)]);
    const ownOf = (personId: string, accountId: string | null) => ownSecretIdentifiers({ projectId: sole.project_id, accountId, personId, among: ['SYNTHETIC_OWN_KEY'] });
    expect(await ownOf(MEMBER, sole.account_id)).toEqual(['SYNTHETIC_OWN_KEY']);
    expect(await ownOf(GUEST, sole.account_id)).toEqual([]);
    // The delivery sites that name no account (the sandbox env) read it from the workspace.
    expect(await ownOf(GUEST, null)).toEqual([]);
  });

  test('a Slack thread with the project_open policy: a member who posts is admitted; a guest gets no grant and waits for the owner', async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, createdBy: CREATOR, sessionId, branchName: sessionId, visibility: 'private' });
    const join = (userId: string, slackUserId: string) =>
      ensureSlackThreadParticipant({
        projectId: sole.project_id, teamId: 'T_GUEST_CLOSURES', threadId: `${sessionId}.thread`, sessionId,
        sessionOwnerId: CREATOR, sessionMetadata: null, channelPolicy: 'project_open', slackUserId, actorUserId: userId,
      });
    const granted = async (userId: string) =>
      (await db.select().from(projectSessionGrants).where(and(eq(projectSessionGrants.sessionId, sessionId), eq(projectSessionGrants.principalId, userId)))).length > 0;
    try {
      expect(await join(MEMBER, 'U_MEMBER')).toBe(true);
      expect(await granted(MEMBER)).toBe(true);
      expect(await join(GUEST, 'U_GUEST')).toBe(false);
      expect(await granted(GUEST)).toBe(false);
    } finally {
      await db.delete(chatThreadParticipants).where(eq(chatThreadParticipants.platformTeamId, 'T_GUEST_CLOSURES'));
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
    }
  });
});

describe("a workspace Bot's Files folder stays closed to a guest (Strix review 4)", () => {
  test('a member reads the Bot folder; a guest gets no grant on it', async () => {
    const folders = async (userId: string) => (await botFolderGrantsFor(sole.project_id, sole.account_id, userId, false)).map((g) => [g.path, g.level]);
    expect(await folders(MEMBER)).toEqual([[`/Bots/${WORKSPACE_BOT}`, 'read']]);
    expect(await folders(GUEST)).toEqual([]);
  });
});

describe('the audit log search closes the workspace audience to a guest (finding 3)', () => {
  const searchable = async (userId: string) => {
    const open = await auditSearchOpenToSql({
      accountId: sole.account_id,
      reader: { userId, bound: null, agentPrincipal: false },
      managesProject: async () => false,
    });
    const rows = await db
      .select({ sessionId: auditEventsAll.sessionId })
      .from(auditEventsAll)
      .where(and(eq(auditEventsAll.accountId, sole.account_id), open ?? sql`true`));
    return new Set(rows.map((row) => row.sessionId));
  };

  test("a member's search returns the shared session's rows; a guest's returns only the session named to them", async () => {
    const member = await searchable(MEMBER);
    expect(member.has(ids.shared)).toBe(true);
    const guest = await searchable(GUEST);
    expect(guest.has(ids.shared)).toBe(false);
    expect(guest.has(ids.named)).toBe(true);
  });
});

describe('a role change leaves no row above the new rung (finding 4)', () => {
  test('demoting a member who holds a direct project:member row to guest removes the row: they are a guest', async () => {
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({ [sole.project_id]: ['member'] });
    expect(await setRole(ownerKey, sole.account_id, DEMOTED, 'guest')).toBe(200);
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({});
    expect(await userIsGuestIn(DEMOTED, sole.account_id, sole.project_id)).toBe(true);
    const rows = [...(await loadSessionAccessRows([ids.shared])).values()];
    expect((await maySeeSessions(DEMOTED, rows)).has(ids.shared)).toBe(false);
  });

  test('promoting the guest who holds a direct project:guest row to member removes the row: they are a member', async () => {
    await grantProjectRole(sole.account_id, sole.project_id, DEMOTED, 'guest');
    expect(await setRole(ownerKey, sole.account_id, DEMOTED, 'member')).toBe(200);
    expect(await directProjectRoles(sole.account_id, DEMOTED)).toEqual({});
    expect(await userIsGuestIn(DEMOTED, sole.account_id, sole.project_id)).toBe(false);
  });

  test('Strix review 2: a member whose team holds project:member, demoted to guest, is a guest: a team role does not lift an account guest', async () => {
    expect(await userIsGuestIn(GROUPED, sole.account_id, sole.project_id)).toBe(false);
    expect(await setRole(ownerKey, sole.account_id, GROUPED, 'guest')).toBe(200);
    expect(await userIsGuestIn(GROUPED, sole.account_id, sole.project_id)).toBe(true);
    const rows = [...(await loadSessionAccessRows([ids.shared])).values()];
    expect((await maySeeSessions(GROUPED, rows)).has(ids.shared)).toBe(false);
    expect(await setRole(ownerKey, sole.account_id, GROUPED, 'member')).toBe(200);
    expect(await userIsGuestIn(GROUPED, sole.account_id, sole.project_id)).toBe(false);
  });

  test('Strix review 2: on a split_pending account, a team project:manager role keeps an account guest a guest there, and the workspace stays in their list', async () => {
    const listed = async () => listAccessible(actorForUser(LEGACY_GROUPED, legacyA.account_id), 'project.read', 'project');
    expect(await listed()).toEqual({ mode: 'allow_only', allowed: new Set([legacyA.project_id]) });
    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_GROUPED, 'guest')).toBe(200);
    expect(await userIsGuestIn(LEGACY_GROUPED, legacyA.account_id, legacyA.project_id)).toBe(true);
    expect(await listed()).toEqual({ mode: 'allow_only', allowed: new Set([legacyA.project_id]) });
  });

  test('Strix review 3: a custom role never lifts a guest: demoted, the guest keeps only what the guest role grants, and reads as a guest', async () => {
    const actor = () => actorForUser(CUSTOMED, sole.account_id);
    const project = { type: 'project' as const, id: sole.project_id };
    const may = async (action: string) => (await authorize(actor(), action, project)).allowed;
    for (const action of CUSTOM_ACTIONS) expect(await may(action)).toBe(true);
    expect(await workspaceRoleFor(actor(), sole.project_id)).toBe('member');
    // The HTTP surface: the custom role lets the member hand a project role to a colleague.
    const key = (await createAccountToken({ accountId: sole.account_id, userId: CUSTOMED, projectId: sole.project_id, name: 'guest-closures-customed' })).secretKey;
    const assign = () =>
      app.request(`/v1/accounts/${sole.account_id}/iam/assignments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ principal_type: 'user', principal_id: MEMBER, role_key: 'member', scope_type: 'project', scope_id: sole.project_id }),
      });
    expect((await assign()).status).toBeLessThan(300);

    expect(await setRole(ownerKey, sole.account_id, CUSTOMED, 'guest')).toBe(200);
    expect(await may('project.members.manage')).toBe(false);
    expect(await may('project.agent.create')).toBe(false);
    expect(await may('project.connector.create')).toBe(false);
    expect(await may('project.read')).toBe(true);
    expect(await workspaceRoleFor(actor(), sole.project_id)).toBe('guest');
    expect(await userIsGuestIn(CUSTOMED, sole.account_id, sole.project_id)).toBe(true);

    // The same write as a guest: refused.
    clearAuthorizeCaches();
    expect((await assign()).status).toBe(403);
  });

  test('Strix review 4: an account-scoped custom role opens no project to a guest; their project stays theirs as a guest', async () => {
    const actor = () => actorForUser(LEGACY_WIDE, legacyA.account_id);
    const reads = async (projectId: string) => (await authorize(actor(), 'project.read', { type: 'project', id: projectId })).allowed;
    expect(await reads(legacyB.project_id)).toBe(true);
    expect(await listAccessible(actor(), 'project.read', 'project')).toEqual({ mode: 'all' });

    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_WIDE, 'guest')).toBe(200);
    expect(await reads(legacyB.project_id)).toBe(false);
    expect(await reads(legacyA.project_id)).toBe(true);
    expect(await listAccessible(actor(), 'project.read', 'project')).toEqual({ mode: 'allow_only', allowed: new Set([legacyA.project_id]) });
    expect(await workspaceRoleFor(actor(), legacyB.project_id)).toBeNull();
    expect(await workspaceRoleFor(actor(), legacyA.project_id)).toBe('guest');
  });

  test('Strix review 5: a member who is a guest of one project lists an account-scoped custom action everywhere but there, as authorize decides it', async () => {
    const actor = () => actorForUser(LEGACY_PROJECT_GUEST, legacyA.account_id);
    const updates = async (projectId: string) => (await authorize(actor(), 'project.trigger.update', { type: 'project', id: projectId })).allowed;
    expect(await updates(legacyB.project_id)).toBe(false);
    expect(await updates(legacyA.project_id)).toBe(true);
    const listed = await listAccessible(actor(), 'project.trigger.update', 'project');
    expect(listed.mode).toBe('allow_only');
    const allowed = listed.mode === 'allow_only' ? listed.allowed : new Set<string>();
    expect([allowed.has(legacyA.project_id), allowed.has(legacyB.project_id)]).toEqual([true, false]);
    // An action the guest role holds stays listed on the guest project.
    const reads = await listAccessible(actor(), 'project.read', 'project');
    expect(reads.mode === 'all' || (reads.mode === 'allow_only' && reads.allowed.has(legacyB.project_id))).toBe(true);
  });

  test('on a split_pending account, demotion to guest replaces each project:member row with project:guest; promotion reverses it', async () => {
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['member'] });
    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'guest')).toBe(200);
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['guest'] });
    expect(await userIsGuestIn(LEGACY_DEMOTED, legacyA.account_id, legacyA.project_id)).toBe(true);
    expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'member')).toBe(200);
    expect(await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED)).toEqual({ [legacyA.project_id]: ['member'] });
  });

  test('Strix review 23: a guest invite whose staged project role has no end keeps the end of the live direct grant on that project', async () => {
    const INVITED = crypto.randomUUID();
    const email = `invited-r23-${INVITED.slice(0, 8)}@example.test`;
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${INVITED}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    try {
      await assignRole(SYSTEM_ACTOR, legacyA.account_id, { principal: { type: 'user', id: INVITED }, roleKey: 'member', scope: { type: 'project', id: legacyB.project_id }, expiresAt: future });
      await assignRole(SYSTEM_ACTOR, legacyA.account_id, { principal: { type: 'pending', id: pendingPrincipalId(email) }, roleKey: 'member', scope: { type: 'project', id: legacyB.project_id } });
      await convertPendingAssignments(legacyA.account_id, email, INVITED, { guest: true });
      const rows = await listAssignments({ accountId: legacyA.account_id, principal: { type: 'user', id: INVITED }, scopeType: 'project', scopeId: legacyB.project_id });
      expect(rows.map((row) => ({ role: row.roleKey, end: row.expiresAt?.toISOString() ?? null }))).toEqual([{ role: 'guest', end: future.toISOString() }]);
    } finally {
      await db.delete(roleAssignments).where(eq(roleAssignments.principalId, INVITED));
      await db.delete(roleAssignments).where(eq(roleAssignments.principalId, pendingPrincipalId(email)));
      await db.execute(sql`delete from auth.users where id = ${INVITED}::uuid`);
    }
  });

  test('Strix review 22: a lapsed project grant stays lapsed through a demotion to guest, a promotion and a guest invite; a live time box keeps its end', async () => {
    const INVITED = crypto.randomUUID();
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    const grantOnB = (userId: string) => assignRole(SYSTEM_ACTOR, legacyA.account_id, { principal: { type: 'user', id: userId }, roleKey: 'member', scope: { type: 'project', id: legacyB.project_id }, expiresAt: future });
    const lapse = async (assignmentId: string) => {
      await db.execute(sql`update kortix.role_assignments set expires_at = now() - interval '1 day' where assignment_id = ${assignmentId}::uuid`);
    };
    const endOnB = async (userId: string) => {
      const rows = await listAssignments({ accountId: legacyA.account_id, principal: { type: 'user', id: userId }, scopeType: 'project', scopeId: legacyB.project_id });
      return rows.map((row) => ({ role: row.roleKey, end: row.expiresAt?.toISOString() ?? null }));
    };
    const clearB = (userId: string) => db.delete(roleAssignments).where(and(eq(roleAssignments.principalId, userId), eq(roleAssignments.scopeId, legacyB.project_id)));
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${INVITED}::uuid, ${`invited-${INVITED.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    try {
      // A lapsed member grant on project B: neither the demotion nor the promotion brings it back.
      await lapse((await grantOnB(LEGACY_DEMOTED)).assignmentId);
      expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'guest')).toBe(200);
      const demoted = await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED);
      expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'member')).toBe(200);
      const promoted = await directProjectRoles(legacyA.account_id, LEGACY_DEMOTED);
      // A live time-boxed member grant on project B: the guest row ends when it did.
      await clearB(LEGACY_DEMOTED);
      await grantOnB(LEGACY_DEMOTED);
      expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'guest')).toBe(200);
      const boxed = await endOnB(LEGACY_DEMOTED);
      expect(await setRole(legacyOwnerKey, legacyA.account_id, LEGACY_DEMOTED, 'member')).toBe(200);
      // A guest invite settles a lapsed direct member grant: it stays lapsed.
      await lapse((await grantOnB(INVITED)).assignmentId);
      await convertPendingAssignments(legacyA.account_id, `invited-${INVITED.slice(0, 8)}@example.test`, INVITED, { guest: true });
      const invited = await directProjectRoles(legacyA.account_id, INVITED);
      expect({ demoted, promoted, boxed, invited }).toEqual({
        demoted: { [legacyA.project_id]: ['guest'] },
        promoted: { [legacyA.project_id]: ['member'] },
        boxed: [{ role: 'guest', end: future.toISOString() }],
        invited: {},
      });
    } finally {
      await clearB(LEGACY_DEMOTED);
      await clearB(INVITED);
      await db.execute(sql`delete from auth.users where id = ${INVITED}::uuid`);
    }
  });
});

describe('Strix review 9: a session in a workspace Space that reaches a guest mounts no Space folder', () => {
  const GUEST_TEAM = crypto.randomUUID();
  const sessions = { guest: crypto.randomUUID(), team: crypto.randomUUID(), member: crypto.randomUUID() };

  beforeAll(async () => {
    await db.insert(accountGroups).values({ groupId: GUEST_TEAM, accountId: sole.account_id, name: 'Synthetic guest team' });
    await db.insert(accountGroupMembers).values({ groupId: GUEST_TEAM, userId: GUEST });
    const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: CREATOR, visibility: 'restricted' as const, groupId: SPACE_OPEN };
    await db.insert(projectSessions).values(Object.values(sessions).map((sessionId) => ({ ...base, sessionId, branchName: sessionId })));
    await db.insert(projectSessionGrants).values([
      { sessionId: sessions.guest, principalType: 'member', principalId: GUEST },
      { sessionId: sessions.team, principalType: 'group', principalId: GUEST_TEAM },
      { sessionId: sessions.member, principalType: 'member', principalId: MEMBER },
    ]);
  });

  afterAll(async () => {
    await db.delete(accountGroupMembers).where(eq(accountGroupMembers.groupId, GUEST_TEAM));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, GUEST_TEAM));
  });

  test('shared with a guest by name or through a team: no Space folder; shared with a member: the Space folder', async () => {
    expect(await sessionGroupOf(sole.project_id, sessions.guest)).toBeNull();
    expect(await sessionGroupOf(sole.project_id, sessions.team)).toBeNull();
    expect((await sessionGroupOf(sole.project_id, sessions.member))?.groupId).toBe(SPACE_OPEN);
  });
});

describe('Strix review 11: a session in a public channel or a DM that reaches a guest who cannot see it mounts no channel folder', () => {
  const CHANNEL = crypto.randomUUID();
  const DM = crypto.randomUUID();
  const JOINED = crypto.randomUUID(); // a guest who joined CHANNEL
  const ids = { alone: crypto.randomUUID(), guest: crypto.randomUUID(), team: crypto.randomUUID(), joined: crypto.randomUUID(), ownGuest: crypto.randomUUID(), dmAlone: crypto.randomUUID(), dmGuest: crypto.randomUUID() };
  const TEAM = crypto.randomUUID();
  let metadata: unknown;

  beforeAll(async () => {
    [{ metadata }] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, sole.project_id));
    await db.update(projects).set({ metadata: { experimental: { session_groups: true, kortix_v2_ux: true, channels: true } } }).where(eq(projects.projectId, sole.project_id));
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${JOINED}::uuid, ${`joined-${JOINED.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    await insertIntoView(db, accountMembers, { userId: JOINED, accountId: sole.account_id, accountRole: 'guest' as const });
    await db.insert(accountGroups).values({ groupId: TEAM, accountId: sole.account_id, name: 'Synthetic guest team r11' });
    await db.insert(accountGroupMembers).values({ groupId: TEAM, userId: GUEST });
    await db.insert(projectSpaces).values([
      { spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `pub-${CHANNEL.slice(0, 6)}`, name: 'pub', createdBy: MEMBER, visibility: 'public' },
      { spaceId: DM, accountId: sole.account_id, projectId: sole.project_id, kind: 'dm', slug: null, name: 'dm', createdBy: MEMBER, dmUserId: MEMBER, dmAgentName: 'worker' },
    ]);
    await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: JOINED, addedBy: MEMBER });
    const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, visibility: 'restricted' as const, agentName: 'worker' };
    await db.insert(projectSessions).values([
      ...[ids.alone, ids.guest, ids.team, ids.joined].map((sessionId) => ({ ...base, sessionId, branchName: sessionId, spaceId: CHANNEL })),
      { ...base, sessionId: ids.ownGuest, branchName: ids.ownGuest, spaceId: CHANNEL, createdBy: JOINED },
      ...[ids.dmAlone, ids.dmGuest].map((sessionId) => ({ ...base, sessionId, branchName: sessionId, spaceId: DM })),
    ]);
    await db.insert(projectSessionGrants).values([
      { sessionId: ids.guest, principalType: 'member', principalId: GUEST },
      { sessionId: ids.team, principalType: 'group', principalId: TEAM },
      { sessionId: ids.joined, principalType: 'member', principalId: JOINED },
      { sessionId: ids.dmGuest, principalType: 'member', principalId: GUEST },
    ]);
    clearAuthorizeCaches();
  });

  afterAll(async () => {
    await db.update(projects).set({ metadata: metadata as never }).where(eq(projects.projectId, sole.project_id));
    await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
    await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
    await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
    await db.delete(projectSpaces).where(inArray(projectSpaces.spaceId, [CHANNEL, DM]));
    await db.delete(accountGroupMembers).where(eq(accountGroupMembers.groupId, TEAM));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, TEAM));
  });

  // The DM owner's own folder, as the drive's grants name it.
  const own = [{ path: '/Users/member', level: 'manage' as const, principalType: 'user' as const, principalId: MEMBER, source: 'system' }];
  const folderOf = (sessionId: string) => sessionSpaceFolder(sole.account_id, sole.project_id, sessionId, own);

  test('shared with a guest by name or through a team: no channel folder; a guest who joined the channel keeps it, in a share and in their own session', async () => {
    expect(await folderOf(ids.alone)).toBe(`/Company/Channels/pub-${CHANNEL.slice(0, 6)}`);
    expect(await folderOf(ids.guest)).toBeNull();
    expect(await folderOf(ids.team)).toBeNull();
    expect(await folderOf(ids.joined)).toBe(`/Company/Channels/pub-${CHANNEL.slice(0, 6)}`);
    expect(await folderOf(ids.ownGuest)).toBe(`/Company/Channels/pub-${CHANNEL.slice(0, 6)}`);
  });

  test("a DM shared with a guest: no DM folder (it lies in its owner's own folder); the owner's DM session keeps it", async () => {
    expect(await folderOf(ids.dmAlone)).toBe('/Users/member/Agents/worker');
    expect(await folderOf(ids.dmGuest)).toBeNull();
  });
});

describe('Strix review 7: a member demoted to guest keeps nothing through a session they started as a member', () => {
  const WORKER_SA = crypto.randomUUID();
  const SCOUT_SA = crypto.randomUUID();
  const staleSession = crypto.randomUUID();
  const staleShared = crypto.randomUUID(); // a worker session STALE shared with the workspace before the demotion
  const scoutSession = crypto.randomUUID();
  const UNGRANTED = crypto.randomUUID(); // a connection account and a secret value with no grant: open to every member
  const tokens = { stale: '', scout: '' };
  const grantOf = (agent: string) => ({ agent, permissions: [], connectors: ['example-tool'], env: 'all' as const });

  beforeAll(async () => {
    const sa = (serviceAccountId: string, agentName: string) => ({
      serviceAccountId,
      accountId: sole.account_id,
      projectId: sole.project_id,
      agentName,
      name: agentName,
      secretHash: `guest-closures-${serviceAccountId}`,
      publicPrefix: `kortix_sa_${serviceAccountId.slice(0, 6)}`,
    });
    await db.insert(serviceAccounts).values([sa(WORKER_SA, 'worker'), sa(SCOUT_SA, 'scout')]);
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {} };
    await db.insert(projectSessions).values([
      { ...base, sessionId: staleSession, branchName: staleSession, createdBy: STALE, agentName: 'worker' },
      { ...base, sessionId: scoutSession, branchName: scoutSession, createdBy: GUEST, agentName: 'scout' },
      { ...base, sessionId: staleShared, branchName: staleShared, createdBy: STALE, agentName: 'worker', visibility: 'project' as const },
    ]);
    // A session credential is valid only while its sandbox is live.
    await db.insert(sessionSandboxes).values(
      [staleSession, scoutSession, staleShared].map((sessionId) => ({
        sandboxId: crypto.randomUUID(),
        sessionId,
        accountId: sole.account_id,
        projectId: sole.project_id,
        externalId: `gc-${sessionId.slice(0, 8)}`,
        status: 'active' as const,
      })),
    );
    // scout is shared with the guest by name; worker with nobody.
    await assignRole(SYSTEM_ACTOR, sole.account_id, {
      principal: { type: 'user', id: GUEST },
      roleKey: 'agent-user',
      scope: { type: 'project', id: sole.project_id },
      object: { type: 'agent', id: 'scout' },
    });
    const mint = async (userId: string, sessionId: string, agent: string) =>
      (await createAccountToken({ accountId: sole.account_id, userId, projectId: sole.project_id, sessionId, name: 'guest-closures-session', agentGrant: grantOf(agent) as never })).secretKey;
    tokens.stale = await mint(STALE, staleSession, 'worker');
    tokens.scout = await mint(GUEST, scoutSession, 'scout');
    // The session was started as a member. The owner then makes them a guest.
    expect(await setRole(ownerKey, sole.account_id, STALE, 'guest')).toBe(200);
  });

  test("the connector gate: the old worker session reaches no workspace connector; the guest's scout session keeps scout's", async () => {
    const stale = await resolveTokenPrincipal(tokens.stale, null);
    expect(stale?.sessionId).toBe(staleSession);
    expect(principalMayUseConnector(stale!, 'example-tool')).toBe(false);
    const scout = await resolveTokenPrincipal(tokens.scout, null);
    expect(principalMayUseConnector(scout!, 'example-tool')).toBe(true);
  });

  test('the connection audience: worker no longer stands in for the demoted guest; scout stands in for the guest it is shared with', async () => {
    const stale = await loadConnectionAudience({ projectId: sole.project_id, accountId: sole.account_id, userId: STALE, agentId: WORKER_SA });
    expect(stale(UNGRANTED)).toBe('out');
    const scout = await loadConnectionAudience({ projectId: sole.project_id, accountId: sole.account_id, userId: GUEST, agentId: SCOUT_SA });
    expect(scout(UNGRANTED)).toBe('open');
  });

  test("the session's secrets: the old worker session is the guest alone and reaches no open value; the scout session keeps its agent", async () => {
    const stale = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId: staleSession });
    expect(stale).toEqual({ personId: STALE, agentId: null, guest: true });
    expect((await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject: stale }))(UNGRANTED)).toBe('out');
    const scout = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId: scoutSession });
    expect(scout).toEqual({ personId: GUEST, agentId: SCOUT_SA });
    expect((await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject: scout }))(UNGRANTED)).toBe('open');
  });

  test("Strix review 10: a member's worker session shared with the guest, by name or through a team, is the guest alone for its secrets", async () => {
    const TEAM = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    const ids = { alone: crypto.randomUUID(), named: crypto.randomUUID(), team: crypto.randomUUID(), member: crypto.randomUUID() };
    await db.insert(accountGroups).values({ groupId: TEAM, accountId: sole.account_id, name: 'Synthetic guest team r10' });
    await db.insert(accountGroupMembers).values({ groupId: TEAM, userId: GUEST });
    await db.insert(projectSessions).values(Object.values(ids).map((sessionId) => ({ ...base, sessionId, branchName: sessionId })));
    await db.insert(projectSessionGrants).values([
      { sessionId: ids.named, principalType: 'member', principalId: GUEST },
      { sessionId: ids.team, principalType: 'group', principalId: TEAM },
      { sessionId: ids.member, principalType: 'member', principalId: OWNER },
    ]);
    try {
      const reachOf = async (sessionId: string) => {
        const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId });
        return { subject, ungranted: (await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject }))(UNGRANTED) };
      };
      // Worker is shared with no guest. The member's own session, and one shared with a member, keep the agent and the open value.
      for (const sessionId of [ids.alone, ids.member]) {
        const { subject, ungranted } = await reachOf(sessionId);
        expect({ agentId: subject.agentId, guest: subject.guest, ungranted }).toEqual({ agentId: WORKER_SA, guest: undefined, ungranted: 'open' });
      }
      // The guest prompts these sessions: no agent, and no value open to everyone.
      for (const sessionId of [ids.named, ids.team]) {
        const { subject, ungranted } = await reachOf(sessionId);
        expect({ agentId: subject.agentId, guest: subject.guest, ungranted }).toEqual({ agentId: null, guest: true, ungranted: 'out' });
      }
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
      await db.delete(accountGroupMembers).where(eq(accountGroupMembers.groupId, TEAM));
      await db.delete(accountGroups).where(eq(accountGroups.groupId, TEAM));
    }
  });

  test("Strix review 11: a member's worker session in a Space or a private channel that names the guest is the guest alone for its secrets", async () => {
    const CHANNEL = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    const ids = { space: crypto.randomUUID(), channel: crypto.randomUUID(), child: crypto.randomUUID() };
    await db.insert(projectSpaces).values({ spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r11-${CHANNEL.slice(0, 6)}`, name: 'r11', createdBy: MEMBER, visibility: 'private' });
    await db.insert(projectSpaceMembers).values([
      { spaceId: CHANNEL, userId: MEMBER, addedBy: MEMBER },
      { spaceId: CHANNEL, userId: GUEST, addedBy: MEMBER },
    ]);
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.space, branchName: ids.space, groupId: SPACE_NAMED },
      { ...base, sessionId: ids.channel, branchName: ids.channel, spaceId: CHANNEL },
      // A session one of these started takes its starter's reach.
      { ...base, sessionId: ids.child, branchName: ids.child, parentSessionId: ids.channel },
    ]);
    try {
      for (const sessionId of Object.values(ids)) {
        const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId });
        const ungranted = (await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject }))(UNGRANTED);
        expect({ sessionId, agentId: subject.agentId, guest: subject.guest, ungranted }).toEqual({ sessionId, agentId: null, guest: true, ungranted: 'out' });
      }
    } finally {
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
      await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
      await db.delete(projectSpaces).where(eq(projectSpaces.spaceId, CHANNEL));
    }
  });

  test("Strix review 15: a member's scout session a guest reaches (scout is shared with them) resolves its secrets as the guest, never as the member", async () => {
    const CHANNEL = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const MEMBERS_OWN = crypto.randomUUID(); // a value narrowed to the member
    await db.insert(projectSpaces).values({ spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r15-${CHANNEL.slice(0, 6)}`, name: 'r15', createdBy: MEMBER, visibility: 'private' });
    await db.insert(projectSpaceMembers).values([
      { spaceId: CHANNEL, userId: MEMBER, addedBy: MEMBER },
      { spaceId: CHANNEL, userId: GUEST, addedBy: MEMBER },
    ]);
    await db.insert(projectSessions).values({ sessionId, branchName: sessionId, accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, createdBy: MEMBER, agentName: 'scout', spaceId: CHANNEL });
    await setSecretAudience({ accountId: sole.account_id, projectId: sole.project_id, secretId: MEMBERS_OWN, principals: [{ principal_type: 'user', principal_id: MEMBER }], grantedBy: OWNER, pending: true });
    try {
      const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId });
      // scout stands in for the guest: the agent keeps its reach, and the person is the guest.
      expect(subject.personId).toBe(GUEST);
      const reachOf = await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject });
      expect(reachOf(MEMBERS_OWN)).toBe('out');
    } finally {
      await db.delete(roleAssignments).where(and(eq(roleAssignments.objectType, 'secret'), eq(roleAssignments.objectId, MEMBERS_OWN)));
      await db.delete(projectSessions).where(eq(projectSessions.sessionId, sessionId));
      await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
      await db.delete(projectSpaces).where(eq(projectSpaces.spaceId, CHANNEL));
    }
  });

  test("Strix review 11: Kortix Browser in a member's worker session shared with the guest reaches no workspace account, whoever prompts it; scout's session keeps it", async () => {
    const connectorId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    const shared = crypto.randomUUID();
    const alone = crypto.randomUUID();
    await db.insert(connectors).values({
      connectorId,
      accountId: sole.account_id,
      projectId: sole.project_id,
      slug: 'kortix-browser',
      name: 'Browser',
      providerType: 'mcp',
      // No sign-in to finish: the account is connected, so only the audience decides.
      config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'none' } },
    });
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: shared, branchName: shared },
      { ...base, sessionId: alone, branchName: alone },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: shared, principalType: 'member', principalId: GUEST });
    try {
      // A shared Kortix Browser account: no audience grant, open to every member.
      await db.insert(connectorConnections).values({ connectionId, accountId: sole.account_id, projectId: sole.project_id, connectorId, label: 'Shop (shop@example.test)', status: 'active', ownerType: 'project', isDefault: true });
      const outcome = (sessionId: string, actingUserId: string, agentPrincipal: { onBehalfOfUserId: string; agentId: string } | null = null) =>
        resolveSessionConnectorConnectionOutcome({ accountId: sole.account_id, projectId: sole.project_id, sessionId, alias: 'kortix-browser', actingUserId, account: connectionId, agentPrincipal });
      // An ungoverned or My Kortix token binds the turn's prompter: the guest, who may not run worker.
      expect((await outcome(shared, GUEST)).kind).toBe('none');
      // A member's turn in that session: the guest reads what it does.
      expect((await outcome(shared, MEMBER)).kind).toBe('none');
      // The member's own session that reaches no guest keeps the account.
      expect((await outcome(alone, MEMBER)).kind).toBe('ok');
      // The guest's session of scout, an agent shared with them, keeps it through scout.
      expect((await outcome(scoutSession, GUEST, { onBehalfOfUserId: GUEST, agentId: SCOUT_SA })).kind).toBe('ok');
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, shared));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [shared, alone]));
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test('Strix review 8: an account given to worker is out of reach of the old worker session; scout reaches the account given to it', async () => {
    const connectorId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    await db.insert(connectors).values({
      connectorId,
      accountId: sole.account_id,
      projectId: sole.project_id,
      slug: 'kortix-browser',
      name: 'Browser',
      providerType: 'mcp',
      config: { url: kortixAgentMcpUrl('browser'), auth: { type: 'bearer' } },
    });
    try {
      await db.insert(connectorConnections).values({ connectionId, accountId: sole.account_id, projectId: sole.project_id, connectorId, label: 'Shop (shop@example.test)', status: 'active', ownerType: 'project', isDefault: true });
      const [row] = await db.select().from(connectors).where(eq(connectors.connectorId, connectorId));
      const given = <P extends { agentGrant?: unknown }>(principal: P): P => ({
        ...principal,
        agentGrant: { ...(principal.agentGrant as object), connectorAccess: [{ slug: 'kortix-browser', connectionId, policySet: null, isDefault: true }] },
      });
      const stale = await resolveTokenPrincipal(tokens.stale, null);
      // Kortix Browser keeps its per-caller sharing for a guest; an account given to worker is not theirs.
      expect(principalMayUseConnector(stale!, 'kortix-browser')).toBe(true);
      expect(await resolveActiveConnectorConnection(given(stale!), row!)).toBeNull();
      const scout = await resolveTokenPrincipal(tokens.scout, null);
      expect((await resolveActiveConnectorConnection(given(scout!), row!))?.connectionId).toBe(connectionId);
    } finally {
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test('Strix review 8: the approval preview of a call the old worker session held reads as nobody; the scout session keeps its caller', async () => {
    const pending = (sessionId: string, actingUserId: string) => ({
      executionId: crypto.randomUUID(),
      accountId: sole.account_id,
      projectId: sole.project_id,
      connectorId: null,
      connectionId: null,
      actionPath: 'example-tool.read',
      sessionId,
      actingUserId,
      status: 'pending_approval' as const,
      expiresAt: null,
      resultSummary: {},
      requestDigest: null,
    });
    expect(await approvalPreviewCaller(pending(staleSession, STALE), 'example-tool')).toBeNull();
    expect((await approvalPreviewCaller(pending(scoutSession, GUEST), 'example-tool'))?.userId).toBe(GUEST);
  });

  test('Strix review 8: on a project with no secret grant, the old worker session resolves no open value; the scout session does', async () => {
    const names = async (sessionId: string) =>
      (await listResolvedProjectSecrets(sole.project_id, null, () => secretAudienceSubject({ projectId: sole.project_id, sessionId }))).map((secret) => secret.identifier);
    expect(await names(staleSession)).not.toContain('SYNTHETIC_OPEN_KEY');
    expect(await names(scoutSession)).toContain('SYNTHETIC_OPEN_KEY');
  });

  test('Strix review 8: a guest session token that may list every session (`project.session.list`) lists only what the guest sees', async () => {
    const lister = (
      await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, sessionId: scoutSession, serviceAccountId: SCOUT_SA, onBehalfOfUserId: GUEST, name: 'guest-closures-lister', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never })
    ).secretKey;
    const res = await app.request(`/v1/projects/${sole.project_id}/sessions`, { headers: { Authorization: `Bearer ${lister}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const rows: any[] = Array.isArray(body) ? body : (body?.sessions ?? body?.items ?? []);
    const listed = new Set(rows.map((row) => row.session_id ?? row.id));
    expect(listed.has(scoutSession)).toBe(true);
    for (const closed of [ids.shared, staleSession, staleShared, TRIGGER_RUN]) expect(listed.has(closed)).toBe(false);
  });

  test('Strix review 8: a chat launch checks the agent the session runs, `default` included: a member runs it, a guest only an agent shared with them', async () => {
    const project = { projectId: sole.project_id, accountId: sole.account_id };
    expect(await userMayLaunchAgent(project, MEMBER, 'default')).toBe(true);
    expect(await userMayLaunchAgent(project, GUEST, 'default')).toBe(false);
    expect(await userMayLaunchAgent(project, GUEST, null)).toBe(false);
    expect(await userMayLaunchAgent(project, GUEST, 'scout')).toBe(true);
  });

  test('Strix review 8: a session the demoted guest shared with the workspace has no agent for them either and reaches no open value', async () => {
    const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId: staleShared });
    expect(subject.agentId).toBeNull();
    expect((await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject }))(UNGRANTED)).toBe('out');
  });

  test('Strix review 9: a session switched to an agent shared with the guest, whose token still acts as worker, gets no agent and no open value', async () => {
    const switched = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, sessionId: switched, branchName: switched, createdBy: GUEST, agentName: 'scout' });
    // Minted for worker; `PUT /sessions/:id/agent` re-points the session at scout and leaves the token's service account.
    await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, sessionId: switched, serviceAccountId: WORKER_SA, name: 'guest-closures-switched', agentGrant: grantOf('scout') as never });
    const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId: switched });
    expect(subject).toEqual({ personId: GUEST, agentId: null, guest: true });
    expect((await loadSecretReach({ projectId: sole.project_id, accountId: sole.account_id, subject }))(UNGRANTED)).toBe('out');
  });

  test("Strix review 9: a guest's agent session administers nothing (no invite, no role change, no members list); its reads stay", async () => {
    const memberScout = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, sessionId: memberScout, branchName: memberScout, createdBy: MEMBER, agentName: 'scout' });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: memberScout, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${memberScout.slice(0, 8)}`, status: 'active' });
    const actorOf = async (userId: string, sessionId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId: userId, name: 'guest-closures-admin', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
      return actorForToken(userId, sole.account_id, minted.tokenId, { sessionId });
    };
    const [guest, member] = [await actorOf(GUEST, scoutSession), await actorOf(MEMBER, memberScout)];
    expect(guest.credential.kind === 'agent_session' && guest.credential.agentPrincipal).toBe(true);
    const project = { type: 'project', id: sole.project_id } as const;
    // The same agent, launched by a member: its grant and the default ceiling decide, as before.
    expect((await authorize(member, 'member.invite', { type: 'account' })).allowed).toBe(true);
    expect((await authorize(member, 'project.members.manage', project)).allowed).toBe(true);
    for (const action of ['member.invite', 'member.update', 'member.read', 'group.members.manage', 'role.create']) {
      expect({ action, allowed: (await authorize(guest, action, { type: 'account' })).allowed }).toEqual({ action, allowed: false });
    }
    for (const action of ['project.members.manage', 'project.members.read', 'project.settings.write']) {
      expect({ action, allowed: (await authorize(guest, action, project)).allowed }).toEqual({ action, allowed: false });
    }
    expect((await authorize(guest, 'account.read', { type: 'account' })).allowed).toBe(true);
    // Writes are absent from the guest allow-list (Strix review 11): the repository write too.
    expect((await authorize(guest, 'project.file.write', project)).reason).toBe('guest_boundary');
    expect((await authorize(guest, 'project.file.read', project)).allowed).toBe(true);
  });

  test("Strix review 11: a guest's agent session acts under the guest allow-list: every catalog action outside it → guest_boundary; the same agent launched by a member → never guest_boundary", async () => {
    const memberScout = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, sessionId: memberScout, branchName: memberScout, createdBy: MEMBER, agentName: 'scout' });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: memberScout, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${memberScout.slice(0, 8)}`, status: 'active' });
    const actorOf = async (userId: string, sessionId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId: userId, name: 'guest-closures-shape', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
      return actorForToken(userId, sole.account_id, minted.tokenId, { sessionId });
    };
    const [guest, member] = [await actorOf(GUEST, scoutSession), await actorOf(MEMBER, memberScout)];
    const project = { type: 'project', id: sole.project_id } as const;
    const catalog = [...Object.values(PROJECT_ACTIONS), ...Object.values(ACCOUNT_ACTIONS)].filter((a) => a !== 'project.create');
    for (const action of catalog) {
      const target = action.startsWith('project.') ? project : ({ type: 'account' } as const);
      const verdict = await authorize(guest, action, target);
      if (GUEST_CHAIN_ALLOWED.has(action)) expect({ action, reason: verdict.reason }).not.toEqual({ action, reason: 'guest_boundary' });
      // A human-only action no agent takes is refused before the chain is read; every other one by the boundary.
      else expect({ action, allowed: verdict.allowed, reason: verdict.reason === 'agent_human_only_action' ? 'guest_boundary' : verdict.reason }).toEqual({ action, allowed: false, reason: 'guest_boundary' });
      const control = await authorize(member, action, target);
      expect({ action, reason: control.reason }).not.toEqual({ action, reason: 'guest_boundary' });
    }
    // Workspace writes are absent from the list; the member's session of the same agent keeps them.
    for (const action of ['project.trigger.create', 'project.secret.write', 'project.app.deploy', 'project.agent.write']) {
      expect({ action, allowed: (await authorize(member, action, project)).allowed }).toEqual({ action, allowed: true });
    }
    for (const action of ['project.file.read', 'project.session.start', 'project.agent.read']) {
      expect({ action, allowed: (await authorize(guest, action, project)).allowed }).toEqual({ action, allowed: true });
    }
  });

  test("Strix review 11: a guest who prompts a member's private session holds the token; the chain reads the token's own person too", async () => {
    const memberPrivate = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, sessionId: memberPrivate, branchName: memberPrivate, createdBy: MEMBER, agentName: 'scout' });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: memberPrivate, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${memberPrivate.slice(0, 8)}`, status: 'active' });
    // A turn the guest drives rebinds the token to them and clears on-behalf-of on a private session (on-behalf-of.ts).
    const minted = await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, sessionId: memberPrivate, serviceAccountId: SCOUT_SA, onBehalfOfUserId: null, name: 'guest-closures-prompt', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
    const guest = await actorForToken(GUEST, sole.account_id, minted.tokenId, { sessionId: memberPrivate });
    expect(guest.credential.kind === 'agent_session' && guest.credential.agentPrincipal && !guest.credential.onBehalfOfUserId).toBe(true);
    const project = { type: 'project', id: sole.project_id } as const;
    expect((await authorize(guest, 'member.invite', { type: 'account' })).reason).toBe('guest_boundary');
    expect((await authorize(guest, 'project.members.manage', project)).reason).toBe('guest_boundary');
    expect((await authorize(guest, 'project.settings.write', project)).reason).toBe('guest_boundary');
    expect((await authorize(guest, 'project.file.read', project)).allowed).toBe(true);
  });

  test('B5 beside AD88: a guest prompting a session of a manager-role agent gets the guest allow-list; the role ceiling never widens it', async () => {
    // The widest role an agent holds is a workspace role (B5: an account role for an agent is 400): `manager`.
    const CHIEF_SA = crypto.randomUUID();
    const own = crypto.randomUUID();
    const guestRun = crypto.randomUUID();
    await db.insert(serviceAccounts).values({ serviceAccountId: CHIEF_SA, accountId: sole.account_id, projectId: sole.project_id, agentName: 'chief', name: 'chief', secretHash: `guest-closures-${CHIEF_SA}`, publicPrefix: `kortix_sa_${CHIEF_SA.slice(0, 6)}` });
    await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'service_account', id: CHIEF_SA }, roleKey: 'manager', scope: { type: 'project', id: sole.project_id } });
    await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'user', id: GUEST }, roleKey: 'agent-user', scope: { type: 'project', id: sole.project_id }, object: { type: 'agent', id: 'chief' } });
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, agentName: 'chief' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: own, branchName: own, createdBy: MEMBER },
      { ...base, sessionId: guestRun, branchName: guestRun, createdBy: GUEST },
    ]);
    clearAuthorizeCaches();
    const actorIn = async (userId: string, sessionId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId, projectId: sole.project_id, sessionId, serviceAccountId: CHIEF_SA, onBehalfOfUserId: userId, name: 'guest-closures-chief', agentGrant: { agent: 'chief', permissions: 'all', connectors: [], env: 'all' } as never });
      return actorForToken(userId, sole.account_id, minted.tokenId, { sessionId });
    };
    const project = { type: 'project', id: sole.project_id } as const;
    try {
      // A member's session of the agent: its manager role reaches a secret write.
      expect((await authorize(await actorIn(MEMBER, own), 'project.secret.write', project)).allowed).toBe(true);
      // The guest prompts a session of the same agent: the guest allow-list decides, the role does not widen it.
      const guest = await actorIn(GUEST, guestRun);
      expect((await authorize(guest, 'project.secret.write', project)).reason).toBe('guest_boundary');
      expect((await authorize(guest, 'project.trigger.create', project)).reason).toBe('guest_boundary');
      // An action on the allow-list that the role also gives stays allowed: the stricter of the two, not a blanket no.
      expect((await authorize(guest, 'project.session.read', project)).allowed).toBe(true);
      // B5's `agent-default` (the reach of an agent with no role: every agent action) widens nothing for the guest either.
      await db.delete(roleAssignments).where(eq(roleAssignments.principalId, CHIEF_SA));
      await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'service_account', id: CHIEF_SA }, roleKey: 'agent-default', scope: { type: 'project', id: sole.project_id } });
      clearAuthorizeCaches();
      // A token reads its activation when it is minted: a new one for each role the agent holds.
      const underDefault = await actorIn(GUEST, guestRun);
      expect((await authorize(await actorIn(MEMBER, own), 'project.secret.write', project)).allowed).toBe(true);
      expect((await authorize(underDefault, 'project.secret.write', project)).reason).toBe('guest_boundary');
      expect((await authorize(underDefault, 'project.session.read', project)).allowed).toBe(true);
    } finally {
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [own, guestRun]));
      await db.delete(roleAssignments).where(eq(roleAssignments.principalId, CHIEF_SA));
      await db.delete(roleAssignments).where(and(eq(roleAssignments.objectType, 'agent'), eq(roleAssignments.objectId, 'chief')));
      await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, CHIEF_SA));
      clearAuthorizeCaches();
    }
  });

  test('Strix review 11, the one predicate: each way a guest stands in a member\'s session puts it under the allow-list, the guest gone too (sticky); a member\'s session with no guest does not', async () => {
    const TEAM = crypto.randomUUID();
    const SPACE = crypto.randomUUID();
    const CHANNEL = crypto.randomUUID();
    const ids = { none: crypto.randomUUID(), grantee: crypto.randomUUID(), team: crypto.randomUUID(), space: crypto.randomUUID(), channel: crypto.randomUUID(), child: crypto.randomUUID(), sticky: crypto.randomUUID() };
    await db.insert(accountGroups).values({ groupId: TEAM, accountId: sole.account_id, name: 'Synthetic chain team' });
    await db.insert(accountGroupMembers).values({ groupId: TEAM, userId: GUEST });
    await db.insert(projectSessionGroups).values({ groupId: SPACE, accountId: sole.account_id, projectId: sole.project_id, name: 'Synthetic chain space', position: 9, visibility: 'private', createdBy: MEMBER });
    await db.insert(projectSessionGroupMembers).values({ groupId: SPACE, userId: GUEST, addedBy: MEMBER });
    await db.insert(projectSpaces).values({ spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `chain-${CHANNEL.slice(0, 6)}`, name: 'chain', createdBy: MEMBER, visibility: 'public' });
    await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: GUEST, addedBy: MEMBER });
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER, agentName: 'scout' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.none, branchName: ids.none },
      { ...base, sessionId: ids.grantee, branchName: ids.grantee },
      { ...base, sessionId: ids.team, branchName: ids.team },
      { ...base, sessionId: ids.space, branchName: ids.space, groupId: SPACE },
      { ...base, sessionId: ids.channel, branchName: ids.channel, spaceId: CHANNEL },
      // A session the grantee's session started: the chain goes up its starters.
      { ...base, sessionId: ids.child, branchName: ids.child, parentSessionId: ids.grantee },
      { ...base, sessionId: ids.sticky, branchName: ids.sticky },
    ]);
    await db.insert(projectSessionGrants).values([
      { sessionId: ids.grantee, principalType: 'member', principalId: GUEST },
      { sessionId: ids.team, principalType: 'group', principalId: TEAM },
      { sessionId: ids.sticky, principalType: 'member', principalId: GUEST },
    ]);
    const memberIn = async (sessionId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-chain', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
      return actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId });
    };
    const project = { type: 'project', id: sole.project_id } as const;
    const verdict = async (sessionId: string) => (await authorize(await memberIn(sessionId), 'project.trigger.create', project)).reason;
    try {
      expect(await verdict(ids.none)).not.toBe('guest_boundary');
      for (const way of ['grantee', 'team', 'space', 'channel', 'child'] as const) {
        expect({ way, reason: await verdict(ids[way]) }).toEqual({ way, reason: 'guest_boundary' });
      }
      // The guest reached it once: the mark stays after the share is taken back.
      expect(await guestInChain({ accountId: sole.account_id, projectId: sole.project_id, sessionId: ids.sticky, callerIds: [MEMBER] })).toBe(true);
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, ids.sticky));
      clearAuthorizeCaches();
      expect(await verdict(ids.sticky)).toBe('guest_boundary');
      const [marked] = await db.select({ at: projectSessions.guestReachedAt }).from(projectSessions).where(eq(projectSessions.sessionId, ids.sticky));
      expect(marked?.at).toBeInstanceOf(Date);
      expect(await verdict(ids.none)).not.toBe('guest_boundary');
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
      await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
      await db.delete(projectSpaces).where(eq(projectSpaces.spaceId, CHANNEL));
      await db.delete(projectSessionGroupMembers).where(eq(projectSessionGroupMembers.groupId, SPACE));
      await db.delete(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE));
      await db.delete(accountGroupMembers).where(eq(accountGroupMembers.groupId, TEAM));
      await db.delete(accountGroups).where(eq(accountGroups.groupId, TEAM));
    }
  });

  test("Strix review 11: the folders an agent was given mount in a session a guest reaches only when that agent is shared with the guest", async () => {
    const drive = await ensureProjectDrive(sole.account_id, sole.project_id);
    const SALES = '/Synthetic sales';
    const SCOUTING = '/Synthetic scouting';
    const grantIds = [
      await setFolderGrant({ drive, path: SALES, principal: { type: 'agent', id: WORKER_SA }, level: 'write', grantedBy: OWNER, source: 'manual' }),
      await setFolderGrant({ drive, path: SCOUTING, principal: { type: 'agent', id: SCOUT_SA }, level: 'write', grantedBy: OWNER, source: 'manual' }),
    ];
    const ids = { plain: crypto.randomUUID(), worker: crypto.randomUUID(), scout: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, createdBy: MEMBER };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.plain, branchName: ids.plain, agentName: 'worker' },
      { ...base, sessionId: ids.worker, branchName: ids.worker, agentName: 'worker' },
      { ...base, sessionId: ids.scout, branchName: ids.scout, agentName: 'scout' },
    ]);
    await db.insert(projectSessionGrants).values([
      { sessionId: ids.worker, principalType: 'member', principalId: GUEST },
      { sessionId: ids.scout, principalType: 'member', principalId: GUEST },
    ]);
    const mounted = async (sessionId: string, agentName: string) =>
      (await planSessionDrives({ accountId: sole.account_id, projectId: sole.project_id, sessionId, bootingUserId: MEMBER, agentName, slots: 16 })).mounts.map((m) => m.path);
    try {
      // The member's own worker session: worker's folder mounts.
      expect(await mounted(ids.plain, 'worker')).toContain(SALES);
      // Shared with the guest, who was never given worker: nothing of worker mounts.
      expect(await mounted(ids.worker, 'worker')).not.toContain(SALES);
      // scout is shared with the guest by name: scout stands in for them, and its folder mounts.
      expect(await mounted(ids.scout, 'scout')).toContain(SCOUTING);
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
      await db.delete(roleAssignments).where(inArray(roleAssignments.assignmentId, grantIds));
    }
  });

  test('Strix review 12: a session token with no service account (a PAT credential) acts under the guest allow-list too; the same token in a session no guest reaches does not', async () => {
    const ids = { shared: crypto.randomUUID(), alone: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values(Object.values(ids).map((sessionId) => ({ ...base, sessionId, branchName: sessionId })));
    await db.insert(sessionSandboxes).values(Object.values(ids).map((sessionId) => ({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' as const })));
    await db.insert(projectSessionGrants).values({ sessionId: ids.shared, principalType: 'member', principalId: GUEST });
    const project = { type: 'project', id: sole.project_id } as const;
    const tokenIn = async (sessionId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, onBehalfOfUserId: MEMBER, name: 'guest-closures-pat' });
      return actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId });
    };
    try {
      const shared = await tokenIn(ids.shared);
      expect(shared.credential.kind).toBe('pat');
      expect((await authorize(shared, 'project.trigger.create', project)).reason).toBe('guest_boundary');
      expect((await authorize(await tokenIn(ids.alone), 'project.trigger.create', project)).reason).not.toBe('guest_boundary');
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
    }
  });

  test('Strix review 12: the guest who made a Space, a channel or a DM is in the chain of every session in it, with no member row', async () => {
    const SPACE = crypto.randomUUID();
    const CHANNEL = crypto.randomUUID();
    const DM = crypto.randomUUID();
    await db.insert(projectSessionGroups).values({ groupId: SPACE, accountId: sole.account_id, projectId: sole.project_id, name: 'Synthetic guest-made space', position: 7, visibility: 'private', createdBy: GUEST });
    await db.insert(projectSpaces).values([
      { spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r12-${CHANNEL.slice(0, 6)}`, name: 'r12', createdBy: GUEST, visibility: 'public' },
      { spaceId: DM, accountId: sole.account_id, projectId: sole.project_id, kind: 'dm', slug: null, name: 'r12 dm', createdBy: MEMBER, dmUserId: GUEST, dmAgentName: 'worker' },
    ]);
    const ids = { space: crypto.randomUUID(), channel: crypto.randomUUID(), dm: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.space, branchName: ids.space, groupId: SPACE },
      { ...base, sessionId: ids.channel, branchName: ids.channel, spaceId: CHANNEL },
      { ...base, sessionId: ids.dm, branchName: ids.dm, spaceId: DM },
    ]);
    try {
      for (const [way, sessionId] of Object.entries(ids)) {
        const chain = await guestChainOf({ accountId: sole.account_id, projectId: sole.project_id, sessionId, callerIds: [MEMBER] });
        expect({ way, guests: chain.guests, marked: chain.marked }).toEqual({ way, guests: [GUEST], marked: true });
      }
    } finally {
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
      await db.delete(projectSpaces).where(inArray(projectSpaces.spaceId, [CHANNEL, DM]));
      await db.delete(projectSessionGroups).where(eq(projectSessionGroups.groupId, SPACE));
    }
  });

  test('Strix review 12: a connector call of a member in a session a guest reaches resolves as the guest alone; in the member\'s own session it does not', async () => {
    const ids = { shared: crypto.randomUUID(), alone: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values(Object.values(ids).map((sessionId) => ({ ...base, sessionId, branchName: sessionId })));
    await db.insert(projectSessionGrants).values({ sessionId: ids.shared, principalType: 'member', principalId: GUEST });
    const scope = { accountId: sole.account_id, projectId: sole.project_id };
    try {
      const shared = await resolveCallSubject(MEMBER, scope, { sessionId: ids.shared, agentName: 'worker' });
      expect({ guest: shared.guest, sessionStandsIn: shared.sessionStandsIn }).toEqual({ guest: true, sessionStandsIn: false });
      expect(principalMayUseConnector({ subject: shared, sessionId: ids.shared } as never, 'example-tool')).toBe(false);
      const alone = await resolveCallSubject(MEMBER, scope, { sessionId: ids.alone, agentName: 'worker' });
      expect(alone.guest).toBe(false);
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
    }
  });

  test("Strix review 13: a connector call never takes another person's identity: a guest calls as themself, anyone else in a guest's chain as nobody", async () => {
    const SECOND = crypto.randomUUID();
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${SECOND}::uuid, ${`guest-closures-${SECOND.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    await insertIntoView(db, accountMembers, { userId: SECOND, accountId: sole.account_id, accountRole: 'guest' as const });
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted', metadata: {}, createdBy: MEMBER, agentName: 'worker', sessionId, branchName: sessionId });
    await db.insert(projectSessionGrants).values([
      { sessionId, principalType: 'member', principalId: SECOND },
      { sessionId, principalType: 'member', principalId: GUEST },
    ]);
    const scope = { accountId: sole.account_id, projectId: sole.project_id };
    const NOBODY = '00000000-0000-0000-0000-000000000000';
    try {
      const asGuest = await resolveCallSubject(GUEST, scope, { sessionId, agentName: 'worker' });
      expect({ userId: asGuest.userId, guest: asGuest.guest }).toEqual({ userId: GUEST, guest: true });
      const asMember = await resolveCallSubject(MEMBER, scope, { sessionId, agentName: 'worker' });
      expect({ userId: asMember.userId, groupIds: asMember.groupIds, guest: asMember.guest }).toEqual({ userId: NOBODY, groupIds: [], guest: true });
      // No guest in the chain now, the mark stays: still nobody, never the member.
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      clearAuthorizeCaches();
      const marked = await resolveCallSubject(MEMBER, scope, { sessionId, agentName: 'worker' });
      expect({ userId: marked.userId, guest: marked.guest }).toEqual({ userId: NOBODY, guest: true });
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      await db.execute(sql`delete from kortix.account_memberships where user_id = ${SECOND}::uuid`);
      await db.execute(sql`delete from auth.users where id = ${SECOND}::uuid`);
    }
  });

  test("Strix review 13: the connections list of a session a guest reaches resolves the guest's audience: a workspace account open to members is not listed", async () => {
    const connectorId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    await db.insert(connectors).values({ connectorId, accountId: sole.account_id, projectId: sole.project_id, slug: 'example-crm', name: 'Example CRM', providerType: 'mcp', config: { url: 'https://crm.example.test/mcp', auth: { type: 'bearer' } } });
    await db.insert(connectorConnections).values({ connectionId, accountId: sole.account_id, projectId: sole.project_id, connectorId, label: 'Sales (sales@example.test)', status: 'active', ownerType: 'project', isDefault: true });
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, createdBy: MEMBER, agentName: 'worker', sessionId, branchName: sessionId });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    // An agent token whose turn has no on_behalf_of (a private session its prompter did not make), and a pat bound to the session.
    const agentKey = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId: WORKER_SA, onBehalfOfUserId: null, name: 'guest-closures-conn-agent', agentGrant: { agent: 'worker', permissions: 'all', connectors: 'all', env: 'all' } as never })).secretKey;
    const patKey = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, onBehalfOfUserId: MEMBER, name: 'guest-closures-conn-pat' })).secretKey;
    const listed = async (key: string) => {
      const res = await app.request(`/v1/projects/${sole.project_id}/connections`, { headers: { Authorization: `Bearer ${key}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { connections: Array<{ connection_id: string }> }).connections.map((row) => row.connection_id);
    };
    try {
      expect(await listed(agentKey)).toContain(connectionId);
      expect(await listed(patKey)).toContain(connectionId);
      await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
      clearAuthorizeCaches();
      expect(await listed(agentKey)).not.toContain(connectionId);
      expect(await listed(patKey)).not.toContain(connectionId);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test("Strix review 16: a member's own account bound to their private session answers to no one once a guest reaches the session: no call resolves it, the session's list omits it", async () => {
    const connectorId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    await db.insert(connectors).values({ connectorId, accountId: sole.account_id, projectId: sole.project_id, slug: 'example-mail', name: 'Example Mail', providerType: 'mcp', config: { url: 'https://mail.example.test/mcp', auth: { type: 'none' } } });
    await db.insert(connectorConnections).values({ connectionId, accountId: sole.account_id, projectId: sole.project_id, connectorId, label: 'Member (member@example.test)', status: 'active', ownerType: 'member', ownerId: MEMBER, isDefault: true });
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, createdBy: MEMBER, agentName: 'worker', sessionId, branchName: sessionId });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    await db.insert(projectSessionConnectorBindings).values({ sessionId, accountId: sole.account_id, projectId: sole.project_id, connectorAlias: 'example-mail', connectorId, connectionId, createdBy: MEMBER });
    const patKey = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, onBehalfOfUserId: MEMBER, name: 'guest-closures-own-account' })).secretKey;
    const resolved = async (caller: string) =>
      (await resolveSessionConnectorConnectionOutcome({ accountId: sole.account_id, projectId: sole.project_id, sessionId, alias: 'example-mail', actingUserId: caller })).kind;
    const listed = async () => {
      const res = await app.request(`/v1/projects/${sole.project_id}/connections`, { headers: { Authorization: `Bearer ${patKey}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { connections: Array<{ connection_id: string }> }).connections.map((row) => row.connection_id);
    };
    try {
      // The member's own private session: their own account resolves and is listed.
      expect(await resolved(MEMBER)).toBe('ok');
      expect(await listed()).toContain(connectionId);
      await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
      clearAuthorizeCaches();
      // A guest reaches it: the account answers to the person the chain resolves as (the guest), never the creator.
      expect(await resolved(GUEST)).toBe('none');
      expect(await resolved(MEMBER)).toBe('none');
      expect(await listed()).not.toContain(connectionId);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      await db.delete(projectSessionConnectorBindings).where(eq(projectSessionConnectorBindings.sessionId, sessionId));
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test("Strix review 13: a session a guest reaches lists only the agents the guest may use, and no general config row reaches it", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted', metadata: {}, createdBy: MEMBER, agentName: 'scout', sessionId, branchName: sessionId });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    const governed = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-objects-agent', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
    const borrowed = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, onBehalfOfUserId: MEMBER, name: 'guest-closures-objects-pat' });
    const actors = async () => [
      await actorForToken(MEMBER, sole.account_id, governed.tokenId, { sessionId }),
      await actorForToken(MEMBER, sole.account_id, borrowed.tokenId, { sessionId }),
    ];
    const guestRule = await objectRuleFor(actorForUser(GUEST, sole.account_id), sole.project_id, 'agent');
    expect({ scout: guestRule.usable('scout'), worker: guestRule.usable('worker') }).toEqual({ scout: true, worker: false });
    try {
      // Before the share: the governed session reads every agent (its service account is no member).
      expect((await objectRuleFor((await actors())[0]!, sole.project_id, 'agent')).everyUsable).toBe(true);
      await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
      clearAuthorizeCaches();
      for (const actor of await actors()) {
        const rule = await objectRuleFor(actor, sole.project_id, 'agent');
        // Never more than its own rule: the member's pat does not use scout, the guest's agent, either.
        const scout = actor.credential.kind === 'agent_session';
        expect({ kind: actor.credential.kind, scout: rule.usable('scout'), worker: rule.usable('worker'), every: rule.everyUsable }).toEqual({ kind: actor.credential.kind, scout, worker: false, every: false });
        expect((await configAudienceOf(actor, sole.project_id)).guest).toBe(true);
      }
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
    }
  });

  test('Strix review 13: a secret is never shared with a person outside the workspace: 400, and no grant waits for their invite', async () => {
    const OUTSIDER = crypto.randomUUID();
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${OUTSIDER}::uuid, ${`guest-closures-${OUTSIDER.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    const grantsOf = async () => (await db.execute(sql`select 1 from kortix.role_assignments where principal_id = ${OUTSIDER}::uuid`)).length;
    try {
      const res = await app.request(`/v1/projects/${sole.project_id}/secrets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'EXAMPLE_OUTSIDER_KEY', value: 'synthetic-value', shared_with: [{ principal_type: 'user', principal_id: OUTSIDER }] }),
      });
      expect(res.status).toBe(400);
      expect(await grantsOf()).toBe(0);
      await expect(
        setSecretAudience({ accountId: sole.account_id, projectId: sole.project_id, secretId: crypto.randomUUID(), principals: [{ principal_type: 'user', principal_id: OUTSIDER }], grantedBy: OWNER, pending: true }),
      ).rejects.toThrow();
      expect(await grantsOf()).toBe(0);
    } finally {
      await db.execute(sql`delete from kortix.role_assignments where principal_id = ${OUTSIDER}::uuid`);
      await db.execute(sql`delete from kortix.project_secrets where project_id = ${sole.project_id}::uuid and name = 'EXAMPLE_OUTSIDER_KEY'`);
      await db.execute(sql`delete from auth.users where id = ${OUTSIDER}::uuid`);
    }
  });

  test('Strix review 16: no person stages a grant for an invited email; a grant planted on a pending principal never converts on accept', async () => {
    const email = `guest-closures-pending-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const pending = pendingPrincipalId(email);
    const created = await app.request(`/v1/projects/${sole.project_id}/secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'EXAMPLE_PENDING_KEY', value: 'synthetic-value' }),
    });
    expect(created.status).toBeLessThan(300);
    const [secret] = await db.execute<{ secret_id: string }>(sql`select secret_id from kortix.project_secrets where project_id = ${sole.project_id}::uuid and name = 'EXAMPLE_PENDING_KEY'`);
    const INVITEE = crypto.randomUUID();
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role)
      values (${INVITEE}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
    const rowsOf = async (principal: string) => (await db.execute(sql`select 1 from kortix.role_assignments where principal_id = ${principal}::uuid and object_type is not null`)).length;
    try {
      // The route: an owner names a pending principal on an object grant → 400, nothing staged.
      const res = await app.request(`/v1/accounts/${sole.account_id}/iam/assignments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ principal_type: 'pending', principal_id: pending, role_key: 'agent-user', scope_type: 'project', scope_id: sole.project_id, object_type: 'secret', object_id: secret!.secret_id }),
      });
      expect(res.status).toBe(400);
      expect(await rowsOf(pending)).toBe(0);
      // A row planted before (no route writes one now): the accept converts no object grant, guest invite or not.
      await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'pending', id: pending }, roleKey: 'agent-user', scope: { type: 'project', id: sole.project_id }, object: { type: 'secret', id: secret!.secret_id }, source: 'invite' });
      expect(await rowsOf(pending)).toBe(1);
      await convertPendingAssignments(sole.account_id, email, INVITEE, { guest: true });
      expect(await rowsOf(INVITEE)).toBe(0);
      expect(await rowsOf(pending)).toBe(0);
    } finally {
      await db.execute(sql`delete from kortix.role_assignments where principal_id in (${pending}::uuid, ${INVITEE}::uuid)`);
      await db.execute(sql`delete from kortix.project_secrets where project_id = ${sole.project_id}::uuid and name = 'EXAMPLE_PENDING_KEY'`);
      await db.execute(sql`delete from auth.users where id = ${INVITEE}::uuid`);
    }
  });

  test("Strix review 12: a guest's turn marks the session before the box gets it; the mark stays after the share is taken back", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted', metadata: {}, createdBy: MEMBER, agentName: 'worker', sessionId, branchName: sessionId });
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    const markOf = async () => (await db.select({ at: projectSessions.guestReachedAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.at ?? null;
    try {
      expect(await markOf()).toBeNull();
      // The prompt route binds the turn to the guest who sends it.
      await bindSessionTurnIdentity({ accountId: sole.account_id, sessionId, prompterUserId: GUEST });
      expect(await markOf()).toBeInstanceOf(Date);
      // A steer of the guest into a running turn, on a session not marked yet.
      await db.update(projectSessions).set({ guestReachedAt: null }).where(eq(projectSessions.sessionId, sessionId));
      await reachBeforeTurn({ sessionId, source: 'ui', userId: GUEST, prompter: GUEST, fromSessions: [], steer: true });
      expect(await markOf()).toBeInstanceOf(Date);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
    }
  });

  test('Strix review 12: an allowed call of a session a guest reaches marks it too; after the share is taken back the session stays under the allow-list', async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted', metadata: {}, createdBy: MEMBER, agentName: 'scout', sessionId, branchName: sessionId });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-allowed', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never });
    const project = { type: 'project', id: sole.project_id } as const;
    try {
      const actor = await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId });
      expect((await authorize(actor, 'project.session.read', project)).reason).not.toBe('guest_boundary');
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      clearAuthorizeCaches();
      expect((await authorize(await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId }), 'project.trigger.create', project)).reason).toBe('guest_boundary');
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
    }
  });

  test('Strix review 12: a session a guest reached and no guest reaches now resolves with no person: no account granted to its creator, no manager reach', async () => {
    const connectorId = crypto.randomUUID();
    const connectionId = crypto.randomUUID();
    const ids = { marked: crypto.randomUUID(), plain: crypto.randomUUID(), owners: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.marked, branchName: ids.marked, createdBy: MEMBER, guestReachedAt: new Date() },
      { ...base, sessionId: ids.plain, branchName: ids.plain, createdBy: MEMBER },
      { ...base, sessionId: ids.owners, branchName: ids.owners, createdBy: OWNER, guestReachedAt: new Date() },
    ]);
    await db.insert(connectors).values({ connectorId, accountId: sole.account_id, projectId: sole.project_id, slug: 'r12-crm', name: 'CRM', providerType: 'mcp', config: { url: 'https://example.test/mcp', auth: { type: 'none' } } });
    await db.insert(connectorConnections).values({ connectionId, accountId: sole.account_id, projectId: sole.project_id, connectorId, label: 'CRM (crm@example.test)', status: 'active', ownerType: 'project', isDefault: true });
    await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'user', id: MEMBER }, roleKey: 'agent-user', scope: { type: 'project', id: sole.project_id }, object: { type: 'connection', id: connectionId } });
    clearAuthorizeCaches();
    const reach = async (sessionId: string) =>
      (await loadConnectionAudience({ projectId: sole.project_id, accountId: sole.account_id, userId: MEMBER, agentId: WORKER_SA, session: { sessionId, callerIds: [MEMBER] } }))(connectionId);
    try {
      expect(await reach(ids.plain)).toBe('in');
      expect(await reach(ids.marked)).toBe('out');
      const subject = await secretAudienceSubject({ projectId: sole.project_id, accountId: sole.account_id, sessionId: ids.owners });
      expect(subject).toEqual({ personId: null, agentId: null, guest: true });
    } finally {
      await db.delete(connectorConnections).where(eq(connectorConnections.connectorId, connectorId));
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test("an allowed read of a member's worker session a guest reaches is the guest's read: worker is not shared with the guest, so the repository stays closed; scout, shared with them, keeps it", async () => {
    const ids = { worker: crypto.randomUUID(), scout: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted' as const, metadata: {}, createdBy: MEMBER };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.worker, branchName: ids.worker, agentName: 'worker' },
      { ...base, sessionId: ids.scout, branchName: ids.scout, agentName: 'scout' },
    ]);
    await db.insert(sessionSandboxes).values(Object.values(ids).map((sessionId) => ({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' as const })));
    await db.insert(projectSessionGrants).values(Object.values(ids).map((sessionId) => ({ sessionId, principalType: 'member' as const, principalId: GUEST })));
    const project = { type: 'project', id: sole.project_id } as const;
    const tokenOf = async (sessionId: string, agent: string, serviceAccountId: string) => {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId, onBehalfOfUserId: MEMBER, name: 'guest-closures-reads', agentGrant: { agent, permissions: 'all', connectors: [], env: 'all' } as never });
      return actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId });
    };
    try {
      const worker = await tokenOf(ids.worker, 'worker', WORKER_SA);
      expect((await authorize(worker, 'project.file.read', project)).reason).toBe('guest_boundary');
      expect((await authorize(worker, 'project.gitops.read', project)).reason).toBe('guest_boundary');
      expect((await authorize(worker, 'project.read', project)).allowed).toBe(true);
      const scout = await tokenOf(ids.scout, 'scout', SCOUT_SA);
      expect((await authorize(scout, 'project.file.read', project)).allowed).toBe(true);
    } finally {
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, Object.values(ids)));
    }
  });

  test("Strix review 13: the account's super admin's session a guest reaches acts under the allow-list too: the bypass does not pass to it", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'restricted', metadata: {}, createdBy: OWNER, agentName: 'worker', sessionId, branchName: sessionId });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    await db.insert(projectSessionGrants).values({ sessionId, principalType: 'member', principalId: GUEST });
    await db.execute(sql`update kortix.account_memberships set is_super_admin = true where account_id = ${sole.account_id}::uuid and user_id = ${OWNER}::uuid`);
    clearAuthorizeCaches();
    const project = { type: 'project', id: sole.project_id } as const;
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: OWNER, projectId: sole.project_id, sessionId, onBehalfOfUserId: OWNER, name: 'guest-closures-super' });
      const actor = await actorForToken(OWNER, sole.account_id, minted.tokenId, { sessionId });
      expect((await authorize(actor, 'project.trigger.create', project)).reason).toBe('guest_boundary');
      expect((await authorize(actor, 'member.invite', { type: 'account' })).allowed).toBe(false);
    } finally {
      await db.execute(sql`update kortix.account_memberships set is_super_admin = false where account_id = ${sole.account_id}::uuid and user_id = ${OWNER}::uuid`);
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, sessionId));
      clearAuthorizeCaches();
    }
  });

  test('Strix review 13: a private channel folder mounts in a session a guest reaches only when the channel names that guest', async () => {
    const PRIVATE = crypto.randomUUID();
    const NAMING = crypto.randomUUID();
    await db.insert(projectSpaces).values([
      { spaceId: PRIVATE, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r13-${PRIVATE.slice(0, 6)}`, name: 'r13', createdBy: MEMBER, visibility: 'private' },
      { spaceId: NAMING, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r13n-${NAMING.slice(0, 6)}`, name: 'r13n', createdBy: MEMBER, visibility: 'private' },
    ]);
    await db.insert(projectSpaceMembers).values([
      { spaceId: PRIVATE, userId: MEMBER, addedBy: MEMBER },
      { spaceId: NAMING, userId: MEMBER, addedBy: MEMBER },
      { spaceId: NAMING, userId: GUEST, addedBy: MEMBER },
    ]);
    const ids = { plain: crypto.randomUUID(), shared: crypto.randomUUID(), naming: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.plain, branchName: ids.plain, spaceId: PRIVATE },
      { ...base, sessionId: ids.shared, branchName: ids.shared, spaceId: PRIVATE },
      { ...base, sessionId: ids.naming, branchName: ids.naming, spaceId: NAMING },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: ids.shared, principalType: 'member', principalId: GUEST });
    const mounted = async (sessionId: string) =>
      (await planSessionDrives({ accountId: sole.account_id, projectId: sole.project_id, sessionId, bootingUserId: MEMBER, agentName: 'worker', slots: 16 })).mounts.map((m) => m.path);
    try {
      const privateFolder = await sessionPrivateChannelFolder(ids.plain);
      expect(privateFolder).not.toBeNull();
      expect(await mounted(ids.plain)).toContain(privateFolder!);
      // Shared with a guest the channel does not name: its folder stays out.
      expect(await mounted(ids.shared)).not.toContain(privateFolder!);
      // The guest is a named member of this channel: its folder mounts.
      expect(await mounted(ids.naming)).toContain((await sessionPrivateChannelFolder(ids.naming))!);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, ids.shared));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, Object.values(ids)));
      await db.delete(projectSpaceMembers).where(inArray(projectSpaceMembers.spaceId, [PRIVATE, NAMING]));
      await db.delete(projectSpaces).where(inArray(projectSpaces.spaceId, [PRIVATE, NAMING]));
    }
  });

  test("Strix review 14: a member's worker session a guest reaches lists and opens only what the guest sees: no session shared with the workspace, none of the member's own", async () => {
    const reached = crypto.randomUUID();
    const own = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, metadata: {}, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: reached, branchName: reached, visibility: 'restricted' as const },
      { ...base, sessionId: own, branchName: own, visibility: 'private' as const },
    ]);
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: reached, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${reached.slice(0, 8)}`, status: 'active' });
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: reached, serviceAccountId: WORKER_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r14-list', agentGrant: { agent: 'worker', permissions: 'all', connectors: [], env: 'all' } as never });
      const actor = await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId: reached });
      const listed = new Set(
        (
          await loadProjectSessionInventory({
            actor,
            projectId: sole.project_id,
            accountId: sole.account_id,
            userId: MEMBER,
            scope: 'visible',
            boundCredentialSessionId: reached,
            agentPrincipal: true,
            probeManageCapability: async () => false,
            limit: 200,
          })
        ).items.map((item) => item.row.sessionId),
      );
      expect(listed.has(reached)).toBe(true);
      // Shared with the whole workspace, and the member's own private session: the guest sees neither.
      expect(listed.has(ids.shared)).toBe(false);
      expect(listed.has(own)).toBe(false);
      const read = (target: string) => loadVisibleSession({ row: projectRow!, userId: MEMBER, actor }, target, reached, reached);
      expect(await read(reached)).not.toBeNull();
      expect(await read(ids.shared)).toBeNull();
      expect(await read(own)).toBeNull();
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
    }
  });

  test("Strix review 19: a session a guest reaches does not open the member's private session that spawned it, on a read route that opens spawn ancestors", async () => {
    const parent = crypto.randomUUID();
    const reached = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: parent, branchName: parent, visibility: 'private' as const, metadata: {} },
      { ...base, sessionId: reached, branchName: reached, visibility: 'restricted' as const, metadata: { spawned_by_session: parent } },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: reached, serviceAccountId: WORKER_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r19-ancestor', agentGrant: { agent: 'worker', permissions: 'all', connectors: [], env: 'all' } as never });
      const actor = await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId: reached });
      const widened = { spawnAncestorRead: true, peerRead: true, triggerReaderRead: true, personRead: true };
      const read = (target: string) => loadVisibleSession({ row: projectRow!, userId: MEMBER, actor }, target, reached, reached, widened);
      expect(await read(reached)).not.toBeNull();
      expect(await read(parent)).toBeNull();
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [parent, reached]));
    }
  });

  test("Strix review 19: the sandbox proxy gate reads a session a guest reaches as the guest: the member's own private session's box stays closed; its own box and its child's stay open", async () => {
    const reached = crypto.randomUUID();
    const own = crypto.randomUUID();
    const child = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: reached, branchName: reached, visibility: 'restricted' as const, metadata: {} },
      { ...base, sessionId: own, branchName: own, visibility: 'private' as const, metadata: {} },
      { ...base, sessionId: child, branchName: child, visibility: 'private' as const, metadata: { spawned_by_session: reached } },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    try {
      const reach = (sessionId: string) =>
        canAccessSandboxSession({ sessionId, projectId: sole.project_id, accountId: sole.account_id, userId: MEMBER, callerSessionId: reached, boundCredentialSessionId: reached });
      expect(await reach(reached)).toBe(true);
      expect(await reach(child)).toBe(true);
      expect(await reach(own)).toBe(false);
      // A person's own request (no session token) still opens the member's own box.
      expect(await canAccessSandboxSession({ sessionId: own, projectId: sole.project_id, accountId: sole.account_id, userId: MEMBER, callerSessionId: null, boundCredentialSessionId: null })).toBe(true);
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [reached, own, child]));
    }
  });

  test("Strix review 20: a member's session token a guest reached gets no owner or manager capability on any session, its own included: no sharing, no lifecycle, no public link", async () => {
    const reached = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: reached, branchName: reached, visibility: 'restricted', metadata: {} });
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: reached, serviceAccountId: WORKER_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r20-caps', agentGrant: { agent: 'worker', permissions: 'all', connectors: [], env: 'all' } as never });
      const actor = await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId: reached });
      const loadedAs = { row: projectRow!, userId: MEMBER, actor };
      const visible = await loadVisibleSession(loadedAs, reached, reached, reached);
      expect(visible).not.toBeNull();
      expect({ isOwner: visible!.isOwner, lifecycle: visible!.canManageLifecycle, sharing: visible!.canManageSharing }).toEqual({ isOwner: false, lifecycle: false, sharing: false });
      const sharing = await loadSessionForSharing(loadedAs, reached, reached);
      expect({ isOwner: sharing?.isOwner, lifecycle: sharing?.canManageLifecycle, sharing: sharing?.canManageSharing }).toEqual({ isOwner: false, lifecycle: false, sharing: false });
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(projectSessions).where(eq(projectSessions.sessionId, reached));
    }
  });

  test("Strix review 20: a guest's own session token does not open the member's private session that spawned it, by REST read or through the box", async () => {
    const parent = crypto.randomUUID();
    const child = crypto.randomUUID();
    await db.insert(projectSessions).values([
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: parent, branchName: parent, visibility: 'private' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: GUEST, agentName: 'worker', sessionId: child, branchName: child, visibility: 'private' as const, metadata: { spawned_by_session: parent } },
    ]);
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, sessionId: child, name: 'guest-closures-r20-own' });
      const actor = await actorForToken(GUEST, sole.account_id, minted.tokenId, { sessionId: child });
      const read = (target: string) => loadVisibleSession({ row: projectRow!, userId: GUEST, actor }, target, child, child, { spawnAncestorRead: true });
      expect(await read(child)).not.toBeNull();
      expect(await read(parent)).toBeNull();
      const box = (target: string) =>
        canAccessSandboxSession({ sessionId: target, projectId: sole.project_id, accountId: sole.account_id, userId: GUEST, callerSessionId: child, boundCredentialSessionId: child, spawnAncestorRead: async () => true, sharedThroughSpace: async () => true });
      expect(await box(child)).toBe(true);
      expect(await box(parent)).toBe(false);
    } finally {
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [parent, child]));
    }
  });

  test("Strix review 21: a guest shares nothing, on their own session too: no sharing change, no public link, no published response; the session's lifecycle stays theirs", async () => {
    const own = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, createdBy: GUEST, agentName: 'scout', sessionId: own, branchName: own, visibility: 'private', metadata: {} });
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    const call = async (method: string, path: string, body: unknown) =>
      (await app.request(`/v1/projects/${sole.project_id}/sessions/${own}${path}`, { method, headers: { Authorization: `Bearer ${guestKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    try {
      const visible = await loadVisibleSession({ row: projectRow!, userId: GUEST }, own, null, null);
      expect({ lifecycle: visible?.canManageLifecycle, sharing: visible?.canManageSharing }).toEqual({ lifecycle: true, sharing: false });
      const forSharing = await loadSessionForSharing({ row: projectRow!, userId: GUEST }, own, null);
      expect({ lifecycle: forSharing?.canManageLifecycle, sharing: forSharing?.canManageSharing }).toEqual({ lifecycle: true, sharing: false });
      expect({
        sharing: await call('PUT', '/sharing', { mode: 'project' }),
        link: await call('POST', '/public-shares', { mode: 'public' }),
        response: await call('PUT', `/turns/${crypto.randomUUID()}/share`, {}),
      }).toEqual({ sharing: 403, link: 403, response: 403 });
      const [row] = await db.select({ visibility: projectSessions.visibility }).from(projectSessions).where(eq(projectSessions.sessionId, own));
      expect(row?.visibility).toBe('private');
    } finally {
      await db.execute(sql`delete from kortix.project_session_public_shares where session_id = ${own}`).catch(() => undefined);
      await db.delete(projectSessions).where(eq(projectSessions.sessionId, own));
    }
  });

  test("Strix review 21: a member's session token a guest reached resizes, reads and messages as the guest: resize 403, no refusal that names a session the guest does not see, no peer listed or messaged outside the guest's reach", async () => {
    // A member's scout session (scout is shared with the guest) that the guest reached by a grant; the guest prompts it,
    // so its token acts on the guest's behalf.
    const reached = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: reached, branchName: reached, visibility: 'restricted', metadata: {} });
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    // No provider identity: the row only admits the token; a resize saves the size and restarts nothing.
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: reached, accountId: sole.account_id, projectId: sole.project_id, status: 'active' });
    try {
      const token = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: reached, serviceAccountId: SCOUT_SA, onBehalfOfUserId: GUEST, name: 'guest-closures-r21-standin', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never })).secretKey;
      const send = async (method: string, path: string, body?: unknown) => {
        const res = await app.request(`/v1/projects/${sole.project_id}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      // scout is shared with the guest, so only the session's own lifecycle rule can refuse the resize.
      const resize = await send('POST', `/sessions/${reached}/resize`, { cpu: 8 });
      const read = await send('GET', `/sessions/${ids.shared}`);
      const reachable = await send('GET', `/sessions/${reached}/reachable?scope=project`);
      const reachableIds = ((reachable.body?.agents ?? []) as Array<{ session_id?: string }>).map((agent) => agent.session_id);
      const message = await send('POST', `/sessions/${reached}/peer-messages`, { to: ids.shared, message: 'Synthetic guest-written instruction' });
      expect({
        resize: { status: resize.status, error: resize.body?.error },
        read: { status: read.status, code: read.body?.code ?? null },
        reachable: { status: reachable.status, listsShared: reachableIds.includes(ids.shared) },
        message: { status: message.status, code: message.body?.code ?? null },
      }).toEqual({
        resize: { status: 403, error: 'Only the session owner or a workspace manager can manage this session' },
        read: { status: 404, code: null },
        reachable: { status: 200, listsShared: false },
        message: { status: 404, code: 'recipient_not_found' },
      });
    } finally {
      await db.delete(sessionPeerMessages).where(eq(sessionPeerMessages.toSessionId, ids.shared));
      await db.delete(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, ids.shared), eq(sessionLifecycleCommands.source, 'system:peer-message')));
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, reached));
      await db.delete(projectSessions).where(eq(projectSessions.sessionId, reached));
    }
  });

  test("a session token whose chain a guest reached messages and prompts (`sessionTokenMayMessage`) only what the guest may prompt; the same member's token in a session no guest reached keeps the member's rule", async () => {
    const reached = crypto.randomUUID();
    const plain = crypto.randomUUID();
    await db.insert(projectSessions).values([
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: reached, branchName: reached, visibility: 'restricted' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: plain, branchName: plain, visibility: 'restricted' as const, metadata: {} },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    try {
      const mayMessage = (bound: string) => sessionTokenMayMessage({ userId: MEMBER, accountId: sole.account_id, projectId: sole.project_id, sessionId: ids.shared, agentMayPrompt: true, boundCredentialSessionId: bound });
      expect({ reached: await mayMessage(reached), plain: await mayMessage(plain) }).toEqual({ reached: false, plain: true });
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [reached, plain]));
    }
  });

  test("Strix review 22: a member's session token a guest reached lists no trigger run its agent reads, changes no owner-managed key of its session, and approves no shutdown of it; the same token kind in a session no guest reached keeps them", async () => {
    const reached = crypto.randomUUID();
    const plain = crypto.randomUUID();
    const run = crypto.randomUUID();
    await db.insert(projectSessions).values([
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: reached, branchName: reached, visibility: 'restricted' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: plain, branchName: plain, visibility: 'restricted' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: run, branchName: run, visibility: 'private' as const, status: 'stopped', metadata: { source: 'trigger:cron', trigger_kind: 'git', trigger_slug: 'synthetic-r22', trigger_session_readers: { humans: 'none', agents: ['scout'] } } },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    // No provider identity: the rows only admit the tokens.
    await db.insert(sessionSandboxes).values([reached, plain].map((sessionId) => ({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, status: 'active' as const })));
    try {
      const keyOf = async (sessionId: string, onBehalfOfUserId: string) => (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId, serviceAccountId: SCOUT_SA, onBehalfOfUserId, name: 'guest-closures-r22', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never })).secretKey;
      const standIn = await keyOf(reached, GUEST);
      const own = await keyOf(plain, MEMBER);
      const send = async (key: string, method: string, path: string, body?: unknown) => {
        const res = await app.request(`/v1/projects/${sole.project_id}${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
      };
      const lists = async (key: string) => {
        const res = await send(key, 'GET', '/sessions');
        const rows: any[] = Array.isArray(res.body) ? res.body : (res.body?.sessions ?? res.body?.items ?? []);
        return rows.some((row) => (row.session_id ?? row.id) === run);
      };
      const ownerKey = await send(standIn, 'PATCH', `/sessions/${reached}`, { metadata: { unattended: true } });
      const shutdown = await send(standIn, 'POST', `/sessions/${reached}/peer-messages`, { to: scoutSession, type: 'shutdown_response', approve: true, message: 'Synthetic shutdown approval' });
      expect({
        listsRun: { standIn: await lists(standIn), own: await lists(own) },
        ownerKey: ownerKey.status,
        shutdown: { status: shutdown.status, code: shutdown.body?.code ?? null },
      }).toEqual({
        listsRun: { standIn: false, own: true },
        ownerKey: 403,
        shutdown: { status: 403, code: 'guest_cannot_stop' },
      });
      const [row] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, reached));
      expect((row?.metadata as Record<string, unknown> | null)?.unattended).toBeUndefined();
    } finally {
      await db.delete(sessionPeerMessages).where(eq(sessionPeerMessages.toSessionId, scoutSession));
      await db.delete(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, scoutSession), eq(sessionLifecycleCommands.source, 'system:peer-message')));
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(sessionSandboxes).where(inArray(sessionSandboxes.sessionId, [reached, plain]));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [reached, plain, run]));
    }
  });

  test("Strix review 22: a session whose chain a guest reached posts into no DM of its member and starts no channel thread; a reply stays the guest's prompt", async () => {
    const DM = crypto.randomUUID();
    const CHANNEL = crypto.randomUUID();
    const marked = crypto.randomUUID();
    const reached = crypto.randomUUID();
    await db.insert(projectSpaces).values([
      { spaceId: DM, accountId: sole.account_id, projectId: sole.project_id, kind: 'dm', slug: null, name: 'r22 dm', createdBy: MEMBER, dmUserId: MEMBER, dmAgentName: 'scout' },
      { spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r22-${CHANNEL.slice(0, 6)}`, name: 'r22', createdBy: MEMBER, visibility: 'public' },
    ]);
    await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: GUEST, addedBy: MEMBER });
    await db.insert(projectSessions).values([
      // A member's private session a guest once reached (the mark stays), no guest left: it reads as nobody.
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: marked, branchName: marked, visibility: 'private' as const, metadata: {}, guestReachedAt: new Date() },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: reached, branchName: reached, visibility: 'restricted' as const, metadata: {} },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    const starts: string[] = [];
    const post = (callerSessionId: string, spaceId: string) => postIntoSpace({
      project: { accountId: sole.account_id, projectId: sole.project_id },
      callerSessionId, spaceId, text: 'Synthetic post', threadId: null, ask: false, actor: null, agentMayPrompt: true,
      startThread: async (spec) => { starts.push(spec.person); return { sessionId: crypto.randomUUID() }; },
    });
    try {
      const intoDm = await post(marked, DM);
      const intoChannel = await post(reached, CHANNEL);
      expect({
        dm: 'status' in intoDm ? intoDm.status : 'error',
        channel: 'status' in intoChannel ? { status: intoChannel.status, code: (intoChannel.body as { code?: string }).code } : 'error',
        starts,
      }).toEqual({ dm: 404, channel: { status: 403, code: 'guest_read_only' }, starts: [] });
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [marked, reached]));
      await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
      await db.delete(projectSpaces).where(inArray(projectSpaces.spaceId, [DM, CHANNEL]));
    }
  });

  test("Strix review 23: a guest's own session writes into no DM and starts no thread; its ask in a thread runs no agent not shared with the guest", async () => {
    const DM = crypto.randomUUID();
    const CHANNEL = crypto.randomUUID();
    const own = crypto.randomUUID();
    const thread = crypto.randomUUID();
    await db.insert(projectSpaces).values([
      { spaceId: DM, accountId: sole.account_id, projectId: sole.project_id, kind: 'dm', slug: null, name: 'r23 dm', createdBy: GUEST, dmUserId: GUEST, dmAgentName: 'scout' },
      { spaceId: CHANNEL, accountId: sole.account_id, projectId: sole.project_id, kind: 'channel', slug: `r23-${CHANNEL.slice(0, 6)}`, name: 'r23', createdBy: MEMBER, visibility: 'public' },
    ]);
    await db.insert(projectSpaceMembers).values({ spaceId: CHANNEL, userId: GUEST, addedBy: MEMBER });
    await db.insert(projectSessions).values([
      // The guest's own private session (scout is shared with them).
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: GUEST, agentName: 'scout', sessionId: own, branchName: own, visibility: 'private' as const, metadata: {} },
      // A member's worker thread in the channel, shared with the guest by name: the guest may prompt it, not run worker.
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: thread, branchName: thread, visibility: 'restricted' as const, metadata: {}, spaceId: CHANNEL },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: thread, principalType: 'member', principalId: GUEST });
    const starts: string[] = [];
    const post = (spaceId: string, threadId: string | null, ask: boolean) => postIntoSpace({
      project: { accountId: sole.account_id, projectId: sole.project_id },
      callerSessionId: own, spaceId, text: 'Synthetic post', threadId, ask, actor: null, agentMayPrompt: true,
      startThread: async (spec) => { starts.push(spec.person); return { sessionId: crypto.randomUUID() }; },
    });
    const outcome = (result: Awaited<ReturnType<typeof post>>) => ('status' in result ? { status: result.status, code: (result.body as { code?: string }).code ?? null } : 'error');
    try {
      const intoDm = outcome(await post(DM, null, false));
      const newThread = outcome(await post(CHANNEL, null, false));
      const askWorker = outcome(await post(CHANNEL, thread, true));
      expect({ intoDm, newThread, askWorker, starts }).toEqual({
        intoDm: { status: 403, code: 'guest_read_only' },
        newThread: { status: 403, code: 'guest_read_only' },
        askWorker: { status: 403, code: 'not_posted' },
        starts: [],
      });
    } finally {
      await db.delete(sessionPeerMessages).where(eq(sessionPeerMessages.toSessionId, thread));
      await db.delete(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, thread), eq(sessionLifecycleCommands.source, 'system:peer-message')));
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, thread));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [own, thread]));
      await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, CHANNEL));
      await db.delete(projectSpaces).where(inArray(projectSpaces.spaceId, [DM, CHANNEL]));
    }
  });

  test("Strix review 23: a guest's own key approves no shutdown of a member's session shared with them; a session a guest once reached starts no thread in its person's chat", async () => {
    const shared = crypto.randomUUID();
    const marked = crypto.randomUUID();
    await db.insert(projectSessions).values([
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: shared, branchName: shared, visibility: 'restricted' as const, metadata: {} },
      // A member's private session a guest once reached (the mark stays), no guest left: it reads as nobody.
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'scout', sessionId: marked, branchName: marked, visibility: 'private' as const, metadata: {}, guestReachedAt: new Date() },
    ]);
    await db.insert(projectSessionGrants).values({ sessionId: shared, principalType: 'member', principalId: GUEST });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: marked, accountId: sole.account_id, projectId: sole.project_id, status: 'active' });
    // The chat routes answer while `channels` is on (`chat` is withdrawn into it).
    const [{ metadata: before }] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, sole.project_id));
    const experimental = ((before as { experimental?: Record<string, unknown> } | null)?.experimental ?? {});
    await db.update(projects).set({ metadata: { ...(before as Record<string, unknown>), experimental: { ...experimental, channels: true } } }).where(eq(projects.projectId, sole.project_id));
    const send = async (key: string, method: string, path: string, body: unknown) => {
      const res = await app.request(`/v1/projects/${sole.project_id}${path}`, { method, headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };
    let created: string | null = null;
    try {
      const shutdown = await send(guestKey, 'POST', `/sessions/${shared}/peer-messages`, { to: scoutSession, type: 'shutdown_response', approve: true, message: 'Synthetic shutdown approval' });
      const token = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: marked, serviceAccountId: SCOUT_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r23-chat', agentGrant: { agent: 'scout', permissions: 'all', connectors: [], env: 'all' } as never })).secretKey;
      const chat = await send(token, 'POST', '/chat/threads', { text: 'Synthetic chat text' });
      created = chat.body?.session_id ?? null;
      expect({
        shutdown: { status: shutdown.status, code: shutdown.body?.code ?? null },
        chat: { status: chat.status, code: chat.body?.code ?? null },
      }).toEqual({
        shutdown: { status: 403, code: 'guest_cannot_stop' },
        chat: { status: 403, code: 'guest_read_only' },
      });
    } finally {
      await db.update(projects).set({ metadata: before as Record<string, unknown> }).where(eq(projects.projectId, sole.project_id));
      await db.delete(sessionPeerMessages).where(eq(sessionPeerMessages.toSessionId, scoutSession));
      await db.delete(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.sessionId, scoutSession), eq(sessionLifecycleCommands.source, 'system:peer-message')));
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, shared));
      await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, marked));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [shared, marked, ...(created ? [created] : [])]));
    }
  });

  test("Strix review 24: a message that can start a turn runs only an agent shared with a guest of the receiver's workspace: across workspaces, held for approval, and at the approval", async () => {
    const { decideHeldMessage, sendPeerMessage } = await import('../projects/peer-messages/service');
    const fromA = crypto.randomUUID();
    const inB = crypto.randomUUID();
    const own = crypto.randomUUID();
    const held = crypto.randomUUID();
    await db.insert(projectSessions).values([
      // The person is a member of A (the sender's workspace) and a guest of B.
      { accountId: legacyA.account_id, projectId: legacyA.project_id, createdBy: LEGACY_PROJECT_GUEST, agentName: 'scout', sessionId: fromA, branchName: fromA, visibility: 'private' as const, metadata: {} },
      { accountId: legacyA.account_id, projectId: legacyB.project_id, createdBy: LEGACY_OWNER, agentName: 'worker', sessionId: inB, branchName: inB, visibility: 'restricted' as const, metadata: {} },
      // The guest's own session, and a member's worker thread shared with the guest that holds messages for approval.
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: GUEST, agentName: 'scout', sessionId: own, branchName: own, visibility: 'private' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: held, branchName: held, visibility: 'restricted' as const, metadata: { inbound: 'hold' } },
    ]);
    await db.insert(projectSessionGrants).values([
      { sessionId: inB, principalType: 'member', principalId: LEGACY_PROJECT_GUEST },
      { sessionId: held, principalType: 'member', principalId: GUEST },
    ]);
    const row = async (id: string) => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, id)))[0]!;
    const statusOf = (outcome: Awaited<ReturnType<typeof sendPeerMessage>>) => (outcome.kind === 'result' ? outcome.result.status : 'ambiguous');
    const caller = (userId: string, accountId: string, readerIsGuest: boolean) => ({
      actor: { userId, accountId, credential: { kind: 'jwt' as const }, ctx: {} }, userId, readerUserId: userId, readerIsGuest, agentMayPrompt: true,
    });
    try {
      // The route reads the guest verdict of the sender's workspace, where the person is a member.
      const across = await sendPeerMessage({
        sender: await row(fromA),
        body: { to: inB, message: 'Synthetic cross-workspace prompt', project_id: legacyB.project_id },
        caller: caller(LEGACY_PROJECT_GUEST, legacyA.account_id, false) as never,
      });
      // A silent post that the receiver holds would run a turn when its person approves it.
      const silentHeld = await sendPeerMessage({
        sender: await row(own),
        body: { to: held, message: 'Synthetic silent post' },
        caller: caller(GUEST, sole.account_id, true) as never,
        noReply: true,
      });
      // A message held before the agent stopped being shared: the approval re-checks it.
      const messageId = `pm_${crypto.randomUUID().replaceAll('-', '')}`;
      await db.insert(sessionPeerMessages).values({
        id: messageId, projectId: sole.project_id, fromSessionId: own, fromHandle: 'scout', toSessionId: held, toHandle: 'worker',
        type: 'message', message: 'Synthetic held prompt', status: 'held', actorUserId: GUEST, expiresAt: new Date(Date.now() + 600_000),
      });
      const decided = await decideHeldMessage({ receiver: await row(held), messageId, approve: true });
      expect({ across: statusOf(across), silentHeld: statusOf(silentHeld), approved: decided.status }).toEqual({
        across: 'refused',
        silentHeld: 'refused',
        approved: 'refused',
      });
    } finally {
      await db.delete(sessionPeerMessages).where(inArray(sessionPeerMessages.toSessionId, [inB, held]));
      await db.delete(sessionLifecycleCommands).where(inArray(sessionLifecycleCommands.sessionId, [inB, held]));
      await db.delete(projectSessionGrants).where(inArray(projectSessionGrants.sessionId, [inB, held]));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [fromA, inB, own, held]));
    }
  });

  test("Strix review 21: a session list with a token whose chain a guest reached, no guest left, backfills no ancestor shared with the workspace", async () => {
    const parent = crypto.randomUUID();
    const marked = crypto.randomUUID();
    await db.insert(projectSessions).values([
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: parent, branchName: parent, visibility: 'project' as const, metadata: {} },
      { accountId: sole.account_id, projectId: sole.project_id, createdBy: MEMBER, agentName: 'worker', sessionId: marked, branchName: marked, visibility: 'restricted' as const, metadata: { spawned_by_session: parent }, guestReachedAt: new Date() },
    ]);
    // The parent stays older than every listed row: it reaches the page only through the ancestor backfill.
    await db.execute(sql`update kortix.project_sessions set updated_at = now() - interval '30 days', created_at = now() - interval '30 days' where session_id = ${parent}`);
    // No provider identity: the row only admits the token; a resize saves the size and restarts nothing.
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: marked, accountId: sole.account_id, projectId: sole.project_id, status: 'active' });
    try {
      const token = (await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: marked, serviceAccountId: WORKER_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r21-list', agentGrant: { agent: 'worker', permissions: 'all', connectors: [], env: 'all' } as never })).secretKey;
      const res = await app.request(`/v1/projects/${sole.project_id}/sessions`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      const rows: any[] = Array.isArray(body) ? body : (body?.sessions ?? body?.items ?? []);
      const listed = new Set(rows.map((row) => row.session_id ?? row.id));
      expect({ own: listed.has(marked), ancestor: listed.has(parent) }).toEqual({ own: true, ancestor: false });
    } finally {
      await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sessionId, marked));
      await db.delete(projectSessions).where(inArray(projectSessions.sessionId, [parent, marked]));
    }
  });

  test("Strix review 14: a member's session of an agent shared with the guest, once the guest reaches it, lists none of the member's own sessions and sees none of the member's channels", async () => {
    // scout stands in for the guest (it is shared with them): the member's own reach still never passes to the guest.
    const reached = crypto.randomUUID();
    const own = crypto.randomUUID();
    const base = { accountId: sole.account_id, projectId: sole.project_id, metadata: {}, createdBy: MEMBER, agentName: 'scout' };
    // `own` is restricted, not private: an agent token lists no private session anyway (private work).
    await db.insert(projectSessions).values([
      { ...base, sessionId: reached, branchName: reached, visibility: 'restricted' as const },
      { ...base, sessionId: own, branchName: own, visibility: 'restricted' as const },
    ]);
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: reached, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${reached.slice(0, 8)}`, status: 'active' });
    await db.insert(projectSessionGrants).values({ sessionId: reached, principalType: 'member', principalId: GUEST });
    const [projectRow] = (await db.select().from(projects).where(eq(projects.projectId, sole.project_id))) as ProjectRow[];
    try {
      const minted = await createAccountToken({ accountId: sole.account_id, userId: MEMBER, projectId: sole.project_id, sessionId: reached, serviceAccountId: SCOUT_SA, onBehalfOfUserId: MEMBER, name: 'guest-closures-r14-scout', agentGrant: grantOf('scout') as never });
      const actor = await actorForToken(MEMBER, sole.account_id, minted.tokenId, { sessionId: reached });
      const listed = new Set(
        (
          await loadProjectSessionInventory({
            actor,
            projectId: sole.project_id,
            accountId: sole.account_id,
            userId: MEMBER,
            scope: 'visible',
            boundCredentialSessionId: reached,
            agentPrincipal: true,
            probeManageCapability: async () => false,
            limit: 200,
          })
        ).items.map((item) => item.row.sessionId),
      );
      expect(listed.has(reached)).toBe(true);
      expect(listed.has(own)).toBe(false);
      expect(listed.has(ids.shared)).toBe(false);
      // Opened by id, too: the member's own session reads as the guest's, so it is closed.
      expect(await loadVisibleSession({ row: projectRow!, userId: MEMBER, actor }, own, reached, reached)).toBeNull();
      // A public channel the member joined and the guest did not: the session's Space reads are the guest's.
      const channel = { spaceId: crypto.randomUUID(), kind: 'channel' as const, visibility: 'public' as const, isDefault: false };
      await db.insert(projectSpaces).values({ ...channel, accountId: sole.account_id, projectId: sole.project_id, slug: `r14-${channel.spaceId.slice(0, 6)}`, name: 'r14', createdBy: MEMBER });
      await db.insert(projectSpaceMembers).values({ spaceId: channel.spaceId, userId: MEMBER, addedBy: MEMBER });
      try {
        expect(canSeeSpace(channel, await spaceAccessFor(sole.project_id, MEMBER, null))).toBe(true);
        expect(canSeeSpace(channel, await spaceAccessFor(sole.project_id, MEMBER, reached))).toBe(false);
      } finally {
        await db.delete(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, channel.spaceId));
        await db.delete(projectSpaces).where(eq(projectSpaces.spaceId, channel.spaceId));
      }
    } finally {
      await db.delete(projectSessionGrants).where(eq(projectSessionGrants.sessionId, reached));
    }
  });

  test('Strix review 14: a session a marked session started carries the mark on, and a turn it writes into another session marks that session', async () => {
    const ids = { parent: crypto.randomUUID(), child: crypto.randomUUID(), target: crypto.randomUUID() };
    const base = { accountId: sole.account_id, projectId: sole.project_id, visibility: 'private' as const, createdBy: MEMBER, agentName: 'worker' };
    await db.insert(projectSessions).values([
      { ...base, sessionId: ids.parent, branchName: ids.parent, metadata: {}, guestReachedAt: new Date() },
      { ...base, sessionId: ids.child, branchName: ids.child, metadata: {}, parentSessionId: ids.parent },
      { ...base, sessionId: ids.target, branchName: ids.target, metadata: {} },
    ]);
    const markOf = async (sessionId: string) => (await db.select({ at: projectSessions.guestReachedAt }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.at ?? null;
    expect(await markOf(ids.child)).toBeNull();
    // A peer message the child writes into another member's session, before anything read the child's chain.
    await markSessionGuestReachedByTurn({ sessionId: ids.target, people: [MEMBER], viaSessionIds: [ids.child] });
    expect(await markOf(ids.target)).toBeInstanceOf(Date);
    // The child's own read puts the mark on its own row.
    expect((await guestChainOf({ accountId: sole.account_id, projectId: sole.project_id, sessionId: ids.child, callerIds: [] })).marked).toBe(true);
    expect(await markOf(ids.child)).toBeInstanceOf(Date);
  });

  test("Strix review 14: the owner's own session a guest reached is no person's own: the config share view shows no general row and no owner standing", async () => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, createdBy: OWNER, sessionId, branchName: sessionId, guestReachedAt: new Date() });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${sessionId.slice(0, 8)}`, status: 'active' });
    const plain = crypto.randomUUID();
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, createdBy: OWNER, sessionId: plain, branchName: plain });
    expect(await sessionIsPersonsAlone(db, plain, OWNER)).toBe(true);
    expect(await sessionIsPersonsAlone(db, sessionId, OWNER)).toBe(false);
    const minted = await createAccountToken({ accountId: sole.account_id, userId: OWNER, projectId: sole.project_id, sessionId, onBehalfOfUserId: OWNER, name: 'guest-closures-r14-share' });
    const actor = await actorForToken(OWNER, sole.account_id, minted.tokenId, { sessionId });
    const view = await configShareView(actor, sole.project_id, '/Config/agents');
    expect(view.ownerOrAdmin).toBe(false);
    expect(view.mayShare).toBe(false);
    expect(view.generalRows).toEqual([]);
  });

  test('Strix review 14: a secret row a connector names by its name, not its identifier, is still bound: its delete is refused', async () => {
    const connectorId = crypto.randomUUID();
    await db.insert(connectors).values({ connectorId, projectId: sole.project_id, accountId: sole.account_id, slug: `r14-${connectorId.slice(0, 6)}`, name: 'r14', providerType: 'mcp', config: {}, authSecret: 'EXAMPLE_BOUND_NAME' });
    try {
      expect(await connectorSecretBindings(sole.project_id, 'EXAMPLE_OTHER_IDENTIFIER', 'example_bound_name')).toEqual([`r14-${connectorId.slice(0, 6)}`]);
      expect(await connectorSecretBindings(sole.project_id, 'EXAMPLE_OTHER_IDENTIFIER', 'EXAMPLE_UNBOUND')).toEqual([]);
    } finally {
      await db.delete(connectors).where(eq(connectors.connectorId, connectorId));
    }
  });

  test("Strix review 10: a guest's session of an activated, ungoverned agent administers nothing with the agent's bound roles", async () => {
    const OPS_SA = crypto.randomUUID();
    const opsSession = crypto.randomUUID();
    await db.insert(serviceAccounts).values({
      serviceAccountId: OPS_SA,
      accountId: sole.account_id,
      projectId: sole.project_id,
      agentName: 'ops',
      name: 'ops',
      secretHash: `guest-closures-${OPS_SA}`,
      publicPrefix: `kortix_sa_${OPS_SA.slice(0, 6)}`,
    });
    await db.insert(projectSessions).values({ accountId: sole.account_id, projectId: sole.project_id, visibility: 'private', metadata: {}, sessionId: opsSession, branchName: opsSession, createdBy: GUEST, agentName: 'ops' });
    await db.insert(sessionSandboxes).values({ sandboxId: crypto.randomUUID(), sessionId: opsSession, accountId: sole.account_id, projectId: sole.project_id, externalId: `gc-${opsSession.slice(0, 8)}`, status: 'active' });
    // An admin binds roles to the agent's service account: it is activated, and its bound roles decide for it.
    await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'service_account', id: OPS_SA }, roleKey: 'admin', scope: { type: 'account' }, source: 'seed' });
    await assignRole(SYSTEM_ACTOR, sole.account_id, { principal: { type: 'service_account', id: OPS_SA }, roleKey: 'manager', scope: { type: 'project', id: sole.project_id }, source: 'seed' });
    clearAuthorizeCaches();
    // No grant: an ungoverned agent, so the token does not authorize as the agent principal (step 5a).
    const minted = await createAccountToken({ accountId: sole.account_id, userId: GUEST, projectId: sole.project_id, sessionId: opsSession, serviceAccountId: OPS_SA, onBehalfOfUserId: GUEST, name: 'guest-closures-ops', agentGrant: null as never });
    const guest = await actorForToken(GUEST, sole.account_id, minted.tokenId, { sessionId: opsSession });
    expect(guest.credential.kind === 'agent_session' && guest.credential.activated && !guest.credential.agentPrincipal).toBe(true);
    const project = { type: 'project', id: sole.project_id } as const;
    for (const action of ['member.invite', 'member.update', 'member.read', 'role.create']) {
      expect({ action, allowed: (await authorize(guest, action, { type: 'account' })).allowed }).toEqual({ action, allowed: false });
    }
    for (const action of ['project.members.manage', 'project.members.read', 'project.settings.write']) {
      expect({ action, allowed: (await authorize(guest, action, project)).allowed }).toEqual({ action, allowed: false });
    }
    // B5: an agent's service account holds no account role (its `admin` row grants nothing), so even `account.read`,
    // on the guest allow-list, is refused: the stricter of the two. A project read the guest holds stays allowed.
    expect((await authorize(guest, 'account.read', { type: 'account' })).allowed).toBe(false);
    expect((await authorize(guest, 'project.read', project)).allowed).toBe(true);
    // Writes are absent from the guest allow-list (Strix review 11): the repository write too.
    expect((await authorize(guest, 'project.file.write', project)).reason).toBe('guest_boundary');
    // ops is not shared with the guest: its reads are the guest's, and a guest reads no repository.
    expect((await authorize(guest, 'project.file.read', project)).reason).toBe('guest_boundary');
    expect((await authorize(guest, 'project.read', project)).allowed).toBe(true);
  });
});
