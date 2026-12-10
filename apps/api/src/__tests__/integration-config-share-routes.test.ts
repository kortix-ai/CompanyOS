/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): sharing a config tree path while `path_access` is on
 * (Drive-style Access Plan A2.5, AD18, T7, T15; A2.7 for `/Project`).
 *
 * `PUT /v1/drives/:id/access` on `/Agents`, `/Skills`, `/Config` or a path
 * below them writes a config grant (`object_type = 'config'`, never a Files
 * grant) to a person, a team or an agent:
 * - only a principal that manages the path, or a workspace owner or admin;
 *   a writer gets 403, and a session never shares (403 `session_cannot_share`);
 * - the path must exist in the served config (404), the person must be in
 *   the workspace, the team in the account, the agent declared (404);
 * - `GET …/access` lists the config grants on the path and above it, and the
 *   role rule as `generalAccess`; a principal that cannot see the path gets 404;
 * - `DELETE …/access/:grantId` removes a config grant, except the one that
 *   gives a seeded agent its read at the path (409 `agent_view_follows_release`).
 * With `path_access` on, `/Project` is shared like any folder; off, it is
 * refused as before. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, iamRoleActions, iamRoles, projectMembers } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');

const world = pathAccessSeedWorld('kortix-config-share-');
const { fx, workspaceAt, configRows } = world;

beforeAll(() => world.setup('integration-config-share-routes'));
afterAll(() => world.teardown());

type Grant = { grantId: string; path: string; inherited: boolean; system: boolean; principalType: string; principalId: string; label: string; level: string };
type Access = { path: string; access: string; grantable: boolean; grants: Grant[]; generalAccess?: { action: string; level: string; others: string } };

/** A person of `w`'s account with a system project role or a custom one of `actions`; their id and bearer. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] }, accountRole: 'member' | 'admin' = 'member') {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`share-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole, isSuperAdmin: false });
  if ('projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `share-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-share-person' })).secretKey;
  return { userId, w: { ...w, token } as Workspace };
}

/** A seeded workspace and its Drive. */
async function sharing(state: 'seeded' | 'unseeded' | 'off' = 'seeded') {
  const w = await workspaceAt(state);
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const access = `/v1/drives/${drive.driveId}/access`;
  const put = (as: Workspace, body: Record<string, unknown>) => call(as, 'PUT', access, body);
  const get = (as: Workspace, path: string) => call(as, 'GET', `${access}?path=${encodeURIComponent(path)}`);
  const del = (as: Workspace, grantId: string) => call(as, 'DELETE', `${access}/${grantId}`);
  return { w, put, get, del };
}

/** A config grant stored as the share route stores it. */
const grant = (w: Workspace, path: string, principal: { type: 'user' | 'agent'; id: string }, level: 'read' | 'write' | 'manage') =>
  withConfigGrantLock(w.projectId, () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal, level, source: 'manual', grantedBy: w.owner }));

const READS_FILES = ['project.read', 'project.file.read'];

describe('sharing a config path', () => {
  test('the owner shares an agent file with a person and an agent; it reads back with the role rule as general access; only config rows (T7)', async () => {
    const { w, put, get } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const toPerson = await put(w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' });
    expect(toPerson.status).toBe(200);
    const toAgent = await put(w, { path: '/Agents/writer.yaml', principalType: 'agent', principalId: 'drafter', level: 'write' });
    expect(toAgent.status).toBe(200);

    const read = await get(w, '/Agents/writer.yaml');
    expect(read.status).toBe(200);
    const body = read.body as unknown as Access;
    expect(body).toMatchObject({ path: '/Agents/writer.yaml', access: 'manage', grantable: true, generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
    const own = body.grants.filter((g) => g.path === '/Agents/writer.yaml' && !g.system);
    expect(own.map((g) => [g.principalType, g.principalType === 'agent' ? g.label : g.principalId, g.level, g.inherited]).sort()).toEqual([
      ['agent', 'drafter', 'write', false],
      ['agent', 'writer', 'read', false],
      ['user', member.userId, 'read', false],
    ]);
    // The seed rows on /Agents are inherited.
    expect(body.grants.some((g) => g.path === '/Agents' && g.inherited && g.label === 'writer' && g.level === 'manage')).toBe(true);
    expect((toPerson.body as { grantId: string }).grantId).toBe(own.find((g) => g.principalType === 'user')!.grantId);

    // Config rows only, never a Files grant of a config tree path.
    const [files] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.role_assignments
       where object_type = 'folder' and scope_id::text = ${w.projectId} and split_part(object_id, '/', 2) in ('Agents', 'Skills', 'Config')`);
    expect(files!.n).toBe(0);
    expect((await configRows(w)).filter((r) => r.path === '/Agents/writer.yaml' && r.source === 'manual').map((r) => [r.who, r.level]).sort()).toEqual([
      ['agent:drafter', 'write'],
      [`user:${member.userId}`, 'read'],
    ]);

    // A team of the account; /Config's general access is project.file.write at write.
    const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: member.userId });
    expect((await put(w, { path: '/Config', principalType: 'group', principalId: team!.groupId, level: 'write' })).status).toBe(200);
    expect((await get(w, '/Config')).body).toMatchObject({ access: 'write', generalAccess: { action: 'project.file.write', level: 'write', others: 'read' } });
  });

  test('who may share: manage there, or an owner or admin; write → 403; a session never shares', async () => {
    const { w, put, get, del } = await sharing();
    const target = await person(w, { actions: READS_FILES });
    const body = (path: string) => ({ path, principalType: 'user', principalId: target.userId, level: 'read' });

    // A manager writes agents: manage on /Agents (the role rule); writes /Config only.
    const manager = await person(w, { projectRole: 'manager' });
    expect((await put(manager.w, body('/Agents/writer.yaml'))).status).toBe(200);
    expect((await put(manager.w, body('/Config/kortix.yaml'))).status).toBe(403);
    // An account admin with no project role shares everywhere (AD18).
    const admin = await person(w, { actions: ['project.read'] }, 'admin');
    expect((await put(admin.w, body('/Config/kortix.yaml'))).status).toBe(200);
    // The owner writes /Config/kortix.yaml (not manage) and still shares it.
    expect((await put(w, body('/Skills/triage'))).status).toBe(200);

    // A shared write is not manage; a shared manage is.
    const writer = await person(w, { actions: READS_FILES });
    const manages = await person(w, { actions: READS_FILES });
    await grant(w, '/Agents/drafter.yaml', { type: 'user', id: writer.userId }, 'write');
    await grant(w, '/Agents/drafter.yaml', { type: 'user', id: manages.userId }, 'manage');
    const refused = await put(writer.w, body('/Agents/drafter.yaml'));
    expect([refused.status, refused.body.message ?? refused.body.error]).toEqual([403, 'You cannot change who has access to this path']);
    expect((await put(manages.w, body('/Agents/drafter.yaml'))).status).toBe(200);
    // ...on that file only.
    expect((await put(manages.w, body('/Agents/reader.yaml'))).status).toBe(403);

    // project.read only: /Agents reads, /Config is not theirs to see.
    const viewer = await person(w, { actions: ['project.read'] });
    expect((await get(viewer.w, '/Agents/writer.yaml')).body).toMatchObject({ access: 'read' });
    expect((await get(viewer.w, '/Config')).status).toBe(404);
    expect((await put(viewer.w, body('/Config'))).status).toBe(404);
    expect((await put(viewer.w, body('/Agents/writer.yaml'))).status).toBe(403);

    // A session never shares, even one whose agent manages /Agents.
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    const fromSession = await put(bearer, body('/Agents/writer.yaml'));
    expect([fromSession.status, fromSession.body.code]).toEqual([403, 'session_cannot_share']);
    const someGrant = ((await get(w, '/Agents/drafter.yaml')).body as unknown as Access).grants.find((g) => g.principalType === 'user')!;
    expect((await del(bearer, someGrant.grantId)).body.code).toBe('session_cannot_share');
    const myKortix = await fx.myKortixSession(w, w.owner);
    expect((await put(myKortix.bearer, body('/Agents/writer.yaml'))).body.code).toBe('session_cannot_share');
  });

  test('refusals: a path the config does not hold, an unknown agent, a person outside the workspace, a team of another account → 404; a Files folder shared with a person → 400', async () => {
    const { w, put } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const share = (path: string, principalType: string, principalId: string) => put(w, { path, principalType, principalId, level: 'read' });
    expect((await share('/Agents/nobody.yaml', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/workflows', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/agents/writer.yaml', 'user', member.userId)).status).toBe(404);
    expect((await share('/Agents/writer.yaml', 'agent', 'nobody')).status).toBe(404);
    expect((await share('/Agents/writer.yaml', 'user', crypto.randomUUID())).status).toBe(404);
    expect((await share('/Agents/writer.yaml', 'group', crypto.randomUUID())).status).toBe(404);
    const files = await share('/Shared', 'user', member.userId);
    expect(files.status).toBe(400);
    expect((await configRows(w)).filter((r) => r.source === 'manual')).toEqual([]);
  });
});

describe('removing a config grant', () => {
  test("a person's grant → 204; the grant that holds a seeded agent's read → 409 agent_view_follows_release; a write above a read → 204", async () => {
    const { w, put, get, del } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const { grantId } = (await put(w, { path: '/Skills/triage', principalType: 'user', principalId: member.userId, level: 'write' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);

    const grants = ((await get(w, '/Skills')).body as unknown as Access).grants;
    const drafterSkills = grants.find((g) => g.path === '/Skills' && g.label === 'drafter')!;
    expect(drafterSkills.level).toBe('read');
    const refused = await del(w, drafterSkills.grantId);
    expect([refused.status, refused.body.code]).toEqual([409, 'agent_view_follows_release']);
    expect((await configRows(w)).some((r) => r.who === 'agent:drafter' && r.path === '/Skills')).toBe(true);

    // drafter keeps /Skills read, so a write on a skill folder goes.
    const raised = (await put(w, { path: '/Skills/triage', principalType: 'agent', principalId: 'drafter', level: 'write' })).body as { grantId: string };
    expect((await del(w, raised.grantId)).status).toBe(204);

    // A person who only writes there cannot remove it.
    const writer = await person(w, { actions: READS_FILES });
    await grant(w, '/Skills/triage', { type: 'user', id: writer.userId }, 'write');
    const again = (await put(w, { path: '/Skills/triage', principalType: 'user', principalId: member.userId, level: 'read' })).body as { grantId: string };
    expect((await del(writer.w, again.grantId)).status).toBe(403);
  });

  test('not seeded: an agent grant goes (the live rule still reads every path)', async () => {
    const { w, put, del } = await sharing('unseeded');
    const { grantId } = (await put(w, { path: '/Skills', principalType: 'agent', principalId: 'reader', level: 'read' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
  });
});

describe('/Project and the flag (A2.7)', () => {
  test('path_access on: /Project is shared like any folder; off: refused, and a config path is a Files path', async () => {
    const on = await sharing();
    expect(((await on.get(on.w, '/Project')).body as unknown as Access).grantable).toBe(true);
    expect((await on.put(on.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' })).status).toBe(200);

    const off = await sharing('off');
    expect(((await off.get(off.w, '/Project')).body as unknown as Access).grantable).toBe(false);
    const refused = await off.put(off.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' });
    expect([refused.status, refused.body.code]).toEqual([400, 'project_folder_not_shareable']);
    // Off, /Agents is no config path: a person is never a Files principal.
    const member = await person(off.w, { actions: READS_FILES });
    expect((await off.put(off.w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' })).status).toBe(400);
    expect(await configRows(off.w)).toEqual([]);
  });
});
