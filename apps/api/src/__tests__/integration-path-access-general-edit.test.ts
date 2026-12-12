/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * stored general access after day one (Drive-style Access Plan A2.12, AD38,
 * AD40, AD43). The operator's switch stored it; from then on only a person
 * with manage changes it, and a role is only an audience:
 * - only manage (or a workspace owner or admin) edits it; a session never
 *   does; a workspace key only inside its scope;
 * - a member added later gets the general access at once;
 * - a promotion to the Manager role takes that role's row at once;
 * - a custom role made later gets the workspace's general access until a
 *   person with manage gives it a row, which applies at once;
 * - a deleted role's row reaches no one, reads `Deleted role`, and the next
 *   switch prunes it;
 * - an IAM role edit changes no content level;
 * - a second switch keeps every row, manual ones included, and derives none;
 * - a `role` row grants no IAM permission: not to the role's holders, and
 *   not through a row that names a role with actions.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { authorize, clearAuthorizeCaches } = await import('../iam/authorize');
const { actorForUser } = await import('../iam/actor');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');

const world = pathAccessSeedWorld('kortix-general-edit-');
const { fx, operatorPut, workspaceAt, generalRows } = world;

beforeAll(() => world.setup('integration-path-access-general-edit'));
afterAll(() => world.teardown());

/** A person of `w`'s account with a system project role or a custom role of `actions`; their id, role id (custom) and bearer. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] }) {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`edit-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  let roleId: string | null = null;
  if ('projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else {
    roleId = await customRole(w, role.actions);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-edit-person' })).secretKey;
  return { userId, roleId, w: { ...w, token } as Workspace };
}

/** A custom project role of `w`'s account holding `actions`; its id. */
async function customRole(w: Workspace, actions: string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `edit-${roleId.slice(0, 8)}`, name: `Synthetic role ${roleId.slice(0, 4)}`, scopeType: 'project' });
  if (actions.length) await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

/** A seeded workspace (general access stored by the switch) and its access routes. */
async function stored(beforeSwitch?: (w: Workspace) => Promise<void>) {
  const w = await workspaceAt(beforeSwitch ? 'off' : 'seeded');
  if (beforeSwitch) {
    await beforeSwitch(w);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
  }
  const drive = (await ensureProjectDrive(w.accountId, w.projectId)).driveId;
  const access = `/v1/drives/${drive}/access`;
  const levelOf = async (as: Workspace, path: string) => {
    const r = await call(as, 'GET', `${access}?path=${encodeURIComponent(path)}`);
    return r.status === 200 ? (r.body.access as string) : r.status;
  };
  const put = (as: Workspace, body: Record<string, unknown>) => call(as, 'PUT', access, body);
  const del = (as: Workspace, grantId: string) => call(as, 'DELETE', `${access}/${grantId}`);
  return { w, levelOf, put, del };
}

const READS_FILES = ['project.read', 'project.file.read'];

describe('who edits general access', () => {
  test('manage edits it (a config grant, a role row, an owner); write never; a session never; a workspace key only inside its scope', async () => {
    const { w, put } = await stored();
    const body = { path: '/Skills', principalType: 'workspace', level: 'read' };
    const before = await generalRows(w);
    // A person with write on /Skills (a config grant) may not; the same person with manage there may.
    const member = await person(w, { projectRole: 'member' });
    const share = (level: 'write' | 'manage') => put(w, { path: '/Skills', principalType: 'user', principalId: member.userId, level });
    expect((await share('write')).status).toBe(200);
    expect(await put(member.w, body)).toMatchObject({ status: 403, body: { code: 'share_needs_manage' } });
    expect(await generalRows(w)).toEqual(before);
    expect((await share('manage')).status).toBe(200);
    expect((await put(member.w, body)).status).toBe(200);
    expect((await generalRows(w)).find((r) => r.who === 'workspace' && r.path === '/Skills')).toEqual({ who: 'workspace', path: '/Skills', level: 'read', source: 'manual' });
    // A session never edits it, its person's manage notwithstanding.
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    expect(await put(bearer, { ...body, level: 'write' })).toMatchObject({ status: 403, body: { code: 'session_cannot_share' } });
    // A workspace key of the owner: only where its scope holds the path's write action.
    const key = (permissions: string[]) => createAccountToken({ accountId: w.accountId, userId: w.owner, projectId: w.projectId, name: 'synthetic-edit-key', scopes: { permissions } });
    const fileWriter = { ...w, token: (await key(['project.read', 'project.file.read', 'project.file.write'])).secretKey } as Workspace;
    expect(await put(fileWriter, { ...body, level: 'write' })).toMatchObject({ status: 403, body: { code: 'key_scope_insufficient' } });
    expect((await put(fileWriter, { path: '/Config', principalType: 'workspace', level: 'read' })).status).toBe(200);
  });
});

describe('who general access reaches', () => {
  test('a member added after the switch gets it at once; raising it reaches every member at once', async () => {
    const { w, levelOf, put } = await stored();
    const late = await person(w, { projectRole: 'member' });
    expect(await levelOf(late.w, '/Agents')).toBe('read');
    expect(await levelOf(late.w, '/Config')).toBe(404);
    expect((await put(w, { path: '/Config', principalType: 'workspace', level: 'write' })).status).toBe(200);
    expect(await levelOf(late.w, '/Config')).toBe('write');
    const later = await person(w, { projectRole: 'member' });
    expect(await levelOf(later.w, '/Config/kortix.yaml')).toBe('write');
  });

  test("a promotion to manager takes the Manager role's row at once; a demotion drops it at once", async () => {
    const { w, levelOf } = await stored();
    const member = await person(w, { projectRole: 'member' });
    expect(await levelOf(member.w, '/Agents')).toBe('read');
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'manager' })).status).toBe(200);
    clearAuthorizeCaches();
    expect(await levelOf(member.w, '/Agents')).toBe('manage');
    expect(await levelOf(member.w, '/Skills')).toBe('write');
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'member' })).status).toBe(200);
    clearAuthorizeCaches();
    expect(await levelOf(member.w, '/Agents')).toBe('read');
    expect(await levelOf(member.w, '/Skills')).toBe(404);
  });

  test('a custom role made after the switch gets the general access, whatever its actions; a row for it applies at once', async () => {
    const { w, levelOf, put } = await stored();
    const holder = await person(w, { actions: [...READS_FILES, 'project.skill.write', 'project.agent.write'] });
    // Roles no longer grant content (AD38): the workspace's general access only.
    expect(await levelOf(holder.w, '/Agents')).toBe('read');
    expect(await levelOf(holder.w, '/Skills')).toBe(404);
    expect((await put(w, { path: '/Skills', principalType: 'role', principalId: holder.roleId, level: 'write' })).status).toBe(200);
    expect(await levelOf(holder.w, '/Skills')).toBe('write');
    expect(await levelOf(holder.w, '/Agents')).toBe('read');
  });
});

describe('a role changed in IAM', () => {
  test("a role's actions edited in IAM: no content level changes; its IAM permission does", async () => {
    let roleHolder = { userId: '', roleId: '' as string | null, w: {} as Workspace };
    const { w, levelOf } = await stored(async (w) => {
      roleHolder = await person(w, { actions: READS_FILES });
    });
    expect(await levelOf(roleHolder.w, '/Skills')).toBe('read');
    const before = await generalRows(w);
    // The role's actions as IAM stores them (the permissions route is plan-gated for this synthetic account: 402).
    await db.insert(iamRoleActions).values(['project.skill.write', 'project.file.write'].map((action) => ({ roleId: roleHolder.roleId!, action })));
    clearAuthorizeCaches();
    expect((await authorize(actorForUser(roleHolder.userId, w.accountId), 'project.skill.write', { type: 'project', id: w.projectId })).allowed).toBe(true);
    expect(await levelOf(roleHolder.w, '/Skills')).toBe('read');
    expect(await levelOf(roleHolder.w, '/Config')).toBe('read');
    expect(await generalRows(w)).toEqual(before);
  });

  test("a deleted role: its row reaches no one and reads 'Deleted role'; the next switch prunes it, and keeps every other row", async () => {
    let holder = { userId: '', roleId: '' as string | null, w: {} as Workspace };
    const { w, levelOf, put } = await stored(async (w) => {
      holder = await person(w, { actions: READS_FILES });
    });
    expect((await put(w, { path: '/Agents', principalType: 'role', principalId: holder.roleId, level: 'manage' })).status).toBe(200);
    const roleKey = (await db.execute<{ key: string }>(sql`select key from kortix.roles where role_id = ${holder.roleId}`))[0]!.key;
    expect((await generalRows(w)).filter((r) => r.who === `role:${roleKey}`).map((r) => [r.path, r.level, r.source])).toEqual([
      ['/Agents', 'manage', 'manual'],
      ['/Config', 'read', 'seed'],
      ['/Skills', 'read', 'seed'],
    ]);
    expect((await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/roles/${holder.roleId}`)).status).toBe(200);
    clearAuthorizeCaches();
    // The person held only that role: the workspace's general access.
    expect(await levelOf(holder.w, '/Agents')).toBe('read');
    expect(await levelOf(holder.w, '/Skills')).toBe(404);
    const drive = (await ensureProjectDrive(w.accountId, w.projectId)).driveId;
    const listed = await call(w, 'GET', `/v1/drives/${drive}/access?path=/Agents`);
    expect((listed.body.general as Array<{ principalType: string; principalId: string | null; label: string }>).filter((r) => r.principalId === holder.roleId).map((r) => r.label)).toEqual(['Deleted role']);
    const others = (await generalRows(w)).filter((r) => r.who !== 'role:deleted');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect(await generalRows(w)).toEqual(others);
  });
});

describe('a second switch', () => {
  test('keeps every row, manual ones included, and derives none: a role made between the switches gets no row', async () => {
    const { w, put } = await stored();
    expect((await put(w, { path: '/Agents', principalType: 'workspace', level: 'write' })).status).toBe(200);
    expect((await put(w, { path: '/Agents/writer.yaml', principalType: 'workspace', level: 'manage' })).status).toBe(200);
    const before = await generalRows(w);
    expect(before.filter((r) => r.source === 'manual').map((r) => `${r.who} ${r.path} ${r.level}`)).toEqual(['workspace /Agents write', 'workspace /Agents/writer.yaml manage']);
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    await person(w, { actions: [...READS_FILES, 'project.file.write'] });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect(await generalRows(w)).toEqual(before);
  });

  test('a seed that derives general access again (its marker lost `general`) keeps every row a person set; it derives the rows of roles made since', async () => {
    const { w, put } = await stored();
    expect((await put(w, { path: '/Agents', principalType: 'workspace', level: 'write' })).status).toBe(200);
    expect((await put(w, { path: '/Agents/writer.yaml', principalType: 'workspace', level: 'manage' })).status).toBe(200);
    const before = await generalRows(w);
    const late = await person(w, { actions: READS_FILES });
    const lateKey = (await db.execute<{ key: string }>(sql`select key from kortix.roles where role_id = ${late.roleId}`))[0]!.key;
    await db
      .update(projects)
      .set({ metadata: sql`jsonb_set(${projects.metadata}, '{path_access_seed}', (${projects.metadata} -> 'path_access_seed') - 'general')` })
      .where(eq(projects.projectId, w.projectId));
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const after = await generalRows(w);
    expect(after.filter((r) => r.who !== `role:${lateKey}`)).toEqual(before);
    expect(after.filter((r) => r.who === `role:${lateKey}`).map((r) => `${r.path} ${r.level} ${r.source}`)).toEqual(['/Config read seed', '/Skills read seed']);
  });
});

describe('a role row grants no IAM permission', () => {
  test("a role row raises its holders' content level only: no IAM action, even from a row whose role holds actions", async () => {
    const { w, levelOf, put } = await stored();
    const holder = await person(w, { actions: ['project.read'] });
    const may = async (action: string) => (await authorize(actorForUser(holder.userId, w.accountId), action, { type: 'project', id: w.projectId })).allowed;
    const actions = ['project.agent.write', 'project.skill.write', 'project.file.read', 'project.file.write', 'project.settings.write'];
    const before = await Promise.all(actions.map(may));
    expect(before).toEqual([false, false, false, false, false]);
    // A row as the routes store it: a folder role, the holders get manage on /Skills.
    expect((await put(w, { path: '/Skills', principalType: 'role', principalId: holder.roleId, level: 'manage' })).status).toBe(200);
    expect(await levelOf(holder.w, '/Skills')).toBe('manage');
    // A row no route stores: it names the system Manager role, which holds every project action.
    const [manager] = await db.execute<{ role_id: string }>(sql`select role_id from kortix.roles where account_id is null and scope_type = 'project' and key = 'manager'`);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      values (${w.accountId}, 'role', ${holder.roleId}, ${manager!.role_id}, 'project', ${w.projectId}, 'config', '/Config', 'manual')`);
    clearAuthorizeCaches();
    expect(await Promise.all(actions.map(may))).toEqual(before);
    // Nor does it open content: only a folder role is a level.
    expect(await levelOf(holder.w, '/Config')).toBe(404);
  });
});
