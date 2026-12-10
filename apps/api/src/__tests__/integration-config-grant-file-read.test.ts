/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * a config grant satisfies the `project.file.read` gate of the raw config
 * routes for the paths it opens (Drive-style Access Plan S4).
 *
 * The built-in project member role holds no `project.file.read`. With
 * `path_access` on, a config grant at read or above that covers every path
 * of one request stands for that right in that request:
 * - `GET /files/content` and `GET /files/raw`: the path read;
 * - `POST /config/changes`: every path the change writes or removes;
 *   `POST /config/restore`: every path it names.
 * After the gate the read scope and the write path decide as before: a
 * person still needs `project.gitops.push` to save, and the path's level
 * decides the write. A request with a path no grant opens, a restore of
 * everything, a session of the person (it never reaches its person's
 * grants), and every request with the flag off answer as before: 403 naming
 * `project.file.read`. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projectMembers } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');

const world = pathAccessSeedWorld('kortix-config-file-read-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-config-grant-file-read'));
afterAll(() => world.teardown());

const FILES: Record<string, string> = { ...CONFIG, 'workflows/x.md': 'X1\n', 'tools/y.md': 'Y1\n' };
const FILE_READ = 'project.file.read';

/** A person of `w`'s account: the built-in project member role, or a custom project role of `actions`. Their id and a bearer. */
async function person(w: Workspace, role: 'member' | { actions: string[] }) {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`file-read-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (role === 'member') await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: 'member' });
  else {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `file-read-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-file-read' })).secretKey;
  return { userId, as: { ...w, token } as Workspace };
}

/** The owner shares tree path `path` with person `userId` at `level` through the Drive access route. */
async function share(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const r = await call(w, 'PUT', `/v1/drives/${drive.driveId}/access`, { path, principalType: 'user', principalId: userId, level });
  expect([path, r.status]).toEqual([path, 200]);
}

const content = (as: Workspace, path: string) => call(as, 'GET', `/v1/projects/${as.projectId}/files/content?path=${encodeURIComponent(path)}`);
const raw = (as: Workspace, path: string) => call(as, 'GET', `/v1/projects/${as.projectId}/files/raw?path=${encodeURIComponent(path)}`);
const save = (as: Workspace, w: Workspace, files: Record<string, string>) =>
  call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: a grant saves',
    files: Object.entries(files).map(([path, text]) => ({ path, content: text })),
    removes: [],
  });

describe('a read grant on /Config/workflows: the member reads there, and only there', () => {
  test('content and raw of workflows/x.md 200; tools/y.md 403 as before; a save passes the gate and meets the push right', async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    // Before the share: the member has no project.file.read, exactly as today.
    expect(await content(member.as, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    await share(w, '/Config/workflows', member.userId, 'read');

    expect(await content(member.as, 'workflows/x.md')).toMatchObject({ status: 200, body: { path: 'workflows/x.md', content: 'X1\n' } });
    expect((await raw(member.as, 'workflows/x.md')).status).toBe(200);
    // A path no grant opens: the gate answers as before.
    expect(await content(member.as, 'tools/y.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await raw(member.as, 'tools/y.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await content(member.as, 'kortix.yaml')).toMatchObject({ status: 403, body: { action: FILE_READ } });

    // A save of the granted path passes the read gate; a person saves directly only with project.gitops.push.
    const saved = await save(member.as, w, { 'workflows/x.md': 'X2\n' });
    expect(saved).toMatchObject({ status: 403, body: { status: 'refused', action: 'project.gitops.push' } });
  });
});

describe('a write grant on /Config/workflows: saves there, refused elsewhere', () => {
  test('a role with project.gitops.push and no project.file.read saves workflows/x.md; any path outside the grant: 403 project.file.read', async () => {
    const w = await workspaceAt('seeded', FILES);
    const pusher = await person(w, { actions: ['project.read', 'project.gitops.push'] });
    await share(w, '/Config/workflows', pusher.userId, 'write');

    expect(await save(pusher.as, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await content(w, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X2\n' } });
    // Every path of the change must be open: one outside the grant refuses the whole change, nothing saved.
    expect(await save(pusher.as, w, { 'tools/y.md': 'Y2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(pusher.as, w, { 'workflows/x.md': 'X3\n', 'tools/y.md': 'Y3\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await content(w, 'tools/y.md')).toMatchObject({ status: 200, body: { content: 'Y1\n' } });

    // A restore that names the path passes the gate; a restore of everything names no path: 403 as before.
    const head = fx.headOf(w);
    expect(await call(pusher.as, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: head, paths: ['workflows/x.md'] })).toMatchObject({ status: 200 });
    expect(await call(pusher.as, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: head })).toMatchObject({ status: 403, body: { action: FILE_READ } });

    // The built-in member with the same grant: past the read gate, the push right refuses its direct save.
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'write');
    expect(await save(member.as, w, { 'workflows/x.md': 'X4\n' })).toMatchObject({ status: 403, body: { status: 'refused', action: 'project.gitops.push' } });
  });
});

describe('a session of the person, and the flag off, get nothing from the grant', () => {
  test("the member's My Kortix session: 403 on read and save; path_access off: a stored grant opens nothing", async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'write');
    expect((await content(member.as, 'workflows/x.md')).status).toBe(200);
    const { bearer } = await fx.myKortixSession(w, member.userId);
    expect(await content(bearer, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(bearer, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });

    const off = await workspaceAt('off', FILES);
    const offMember = await person(off, { actions: ['project.read', 'project.gitops.push'] });
    await withConfigGrantLock(off.projectId, () =>
      setConfigGrant({
        accountId: off.accountId,
        projectId: off.projectId,
        path: '/Config/workflows',
        principal: { type: 'user', id: offMember.userId },
        level: 'write',
        source: 'manual',
        grantedBy: off.owner,
      }),
    );
    expect(await content(offMember.as, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(offMember.as, off, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
  });
});
