/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): who reaches the project folder `/Project` (Config Volume Plan
 * P6.1, drives/project-folder.ts). The project's import made the folder.
 *
 * Sessions (`planSessionDrives`, the plan a box mounts):
 * - flag `config_volume` off: no `/Project`, and the plan equals the plan of
 *   the same project before the import made the folder;
 * - on, with repository access: mounted at /drives/project, read-write when
 *   the Git proxy would take the session's push to its own branch (its token's
 *   actor holds `project.gitops.read`), read-only when it would not (in a
 *   1:1 workspace every member holds it; here the account is a legacy
 *   multi-project one, where a custom role can leave it out);
 * - on, without repository access: not mounted;
 * - one slot, right after the person's own folder, before the agent's folders.
 * People (`GET /v1/drives/:id/files`, `GET …/files/content`, by their own token):
 * - `project.file.read`: sees the folder and reads its bytes, at `read`;
 * - `project.file.write` with `project.gitops.push`: `write`; without push: `read`;
 * - without `project.file.read`: never sees it; with the flag off nobody
 *   does, an account owner aside (the admin rule).
 * Sharing (`PUT /v1/drives/:id/access`): 400 `project_folder_not_shareable`
 * for the folder and every path in it; a folder outside it is shared.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';

const { accountMembers, accounts, iamRoleActions, iamRoles, projectMembers, projectSessions, projects, roleAssignments, serviceAccounts } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { ensureProjectDrive, openVolumeFor, planSessionDrives, setFolderGrant } = await import('../drives/service');
const { insertIntoView } = await import('./helpers/compat-views');
const { installFakePlatinum, putFakeFile, removeFakePlatinum } = await import('./helpers/config-import');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
/** A second project makes the account a legacy multi-project one: membership alone grants no project right there. */
const OTHER_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const READER = crypto.randomUUID();
const WRITER = crypto.randomUUID();
const HALF = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const HELPER = crypto.randomUUID();
/** Sessions of the agent `helper`: pushes its branch; repository access but no push; no repository access. */
const PUSHES = crypto.randomUUID();
const READS = crypto.randomUUID();
const NO_REPO = crypto.randomUUID();
const MADE = { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const GUIDE = '# Guide\n';

let driveId = '';
const keys: Record<string, string> = {};

/** The project's flags and folder record, as the import and an operator leave them. */
async function setProject(state: { configVolume: boolean; made: boolean }) {
  await db
    .update(projects)
    .set({ metadata: { experimental: { shared_drives: true, config_volume: state.configVolume }, ...(state.made ? { project_folder: MADE } : {}) } })
    .where(eq(projects.projectId, PROJECT));
}

async function customRole(name: string, actions: string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: ACCOUNT, key: `${name}-${roleId.slice(0, 8)}`, name, scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

async function person(userId: string, label: string, accountRole: 'owner' | 'member', projectRole?: string) {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${`${label}-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole });
  if (projectRole) {
    await db.insert(roleAssignments).values({ accountId: ACCOUNT, principalType: 'user', principalId: userId, roleId: projectRole, scopeType: 'project', scopeId: PROJECT });
  }
  keys[userId] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `project-folder-${label}` })).secretKey;
}

/** A private session of `helper` started by `createdBy`, with its session token. */
async function session(sessionId: string, createdBy: string, metadata: Record<string, unknown>) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `session/${sessionId}`,
    createdBy,
    visibility: 'private',
    origin: 'user',
    agentName: 'helper',
    metadata,
  });
  await createAccountToken({ accountId: ACCOUNT, userId: createdBy, projectId: PROJECT, sessionId, name: `project-folder-session-${sessionId.slice(0, 8)}` });
}

const plan = (sessionId: string, bootingUserId: string, slots = 16) =>
  planSessionDrives({ accountId: ACCOUNT, projectId: PROJECT, sessionId, bootingUserId, agentName: 'helper', slots });
const projectMount = async (sessionId: string, bootingUserId: string) => (await plan(sessionId, bootingUserId)).mounts.find((m) => m.path === '/Project') ?? null;
const as = (userId: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${keys[userId]}`, 'content-type': 'application/json' } });
const list = (userId: string, path: string) => as(userId, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`);
const read = (userId: string, path: string) => as(userId, `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
const share = (userId: string, path: string) =>
  as(userId, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path, principalType: 'agent', principalId: 'helper', level: 'read' }) });

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only project-folder-access');
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`);
  installFakePlatinum();
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'project-folder-access' });
  await db.insert(projects).values([
    { projectId: PROJECT, accountId: ACCOUNT, name: 'project-folder-access', repoUrl: 'https://example.test/project-folder-access.git', splitPending: true },
    { projectId: OTHER_PROJECT, accountId: ACCOUNT, name: 'project-folder-other', repoUrl: 'https://example.test/project-folder-other.git', splitPending: true },
  ]);
  await setProject({ configVolume: true, made: true });
  const reads = await customRole('files-reader', ['project.read', 'project.file.read']);
  const writes = await customRole('files-writer', ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.read', 'project.gitops.push']);
  const half = await customRole('files-editor', ['project.read', 'project.file.read', 'project.file.write']);
  await person(OWNER, 'owner', 'owner');
  await person(READER, 'reader', 'member', reads);
  await person(WRITER, 'writer', 'member', writes);
  await person(HALF, 'editor', 'member', half);
  await person(MEMBER, 'member', 'member');
  await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' });
  await db.insert(serviceAccounts).values({
    serviceAccountId: HELPER,
    accountId: ACCOUNT,
    projectId: PROJECT,
    agentName: 'helper',
    name: 'helper',
    secretHash: `project-folder-${HELPER}`,
    publicPrefix: 'kortix_sa_pfold',
  });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  putFakeFile(drive.platinumVolumeName, '/Project/docs/guide.md', Buffer.from(GUIDE));
  putFakeFile(drive.platinumVolumeName, '/Project/Memory/notes.md', Buffer.from('# Notes\n'));
  await setFolderGrant({ drive, path: '/Shared/Reports', principal: { type: 'agent', id: HELPER }, level: 'write', grantedBy: OWNER });
  await session(PUSHES, WRITER, {});
  await session(READS, READER, {});
  await session(NO_REPO, WRITER, { repository_access: false });
});

afterAll(async () => {
  removeFakePlatinum();
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const userId of [OWNER, READER, WRITER, HALF, MEMBER]) await db.execute(sql`DELETE FROM auth.users WHERE id = ${userId}::uuid`);
});

describe('a session mounts /Project by its repository access', () => {
  test('flag off: no /Project, and the plan is the plan before the import made the folder', async () => {
    await setProject({ configVolume: false, made: false });
    const before = await plan(PUSHES, WRITER);
    await setProject({ configVolume: false, made: true });
    const after = await plan(PUSHES, WRITER);
    expect(after.mounts.map((m) => m.path)).not.toContain('/Project');
    expect(after).toEqual(before);
    await setProject({ configVolume: true, made: true });
  });

  test('flag on: read-write when the session may push its own branch, read-only when not, absent without repository access', async () => {
    expect(await projectMount(PUSHES, WRITER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: false });
    expect(await projectMount(READS, READER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: true });
    expect(await projectMount(NO_REPO, WRITER)).toBeNull();
  });

  test('flag on but no folder made yet: not mounted', async () => {
    await setProject({ configVolume: true, made: false });
    expect(await projectMount(PUSHES, WRITER)).toBeNull();
    await setProject({ configVolume: true, made: true });
  });

  test("one slot, right after the person's own folder and before the agent's folders", async () => {
    const two = await plan(PUSHES, WRITER, 2);
    expect(two.mounts.map((m) => [m.path.startsWith('/Users/') ? 'own' : m.path, m.mountPath])).toEqual([
      ['own', '/drives/me'],
      ['/Project', '/drives/project'],
    ]);
    expect(two.skipped).toEqual(['/Shared/Reports']);
    const three = await plan(PUSHES, WRITER, 3);
    expect(three.mounts.map((m) => (m.path.startsWith('/Users/') ? 'own' : m.path))).toEqual(['own', '/Project', '/Shared/Reports']);
  });
});

describe('a person sees /Project by their project rights', () => {
  test('project.file.read: sees the folder at read and reads its bytes', async () => {
    const res = await list(READER, '/Project');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access: string; entries: Array<{ path: string; type: string }> };
    expect(body.access).toBe('read');
    expect(body.entries.map((e) => `${e.type} ${e.path}`).sort()).toEqual(['dir /Project/Memory', 'dir /Project/docs']);
    const file = await read(READER, '/Project/docs/guide.md');
    expect(file.status).toBe(200);
    expect(await file.text()).toBe(GUIDE);
    const root = (await (await list(READER, '/')).json()) as { entries: Array<{ path: string }> };
    expect(root.entries.map((e) => e.path)).toContain('/Project');
  });

  test('file write with git push: write; file write without git push: read', async () => {
    expect(((await (await list(WRITER, '/Project')).json()) as { access: string }).access).toBe('write');
    expect(((await (await list(HALF, '/Project')).json()) as { access: string }).access).toBe('read');
  });

  test('without project.file.read: never sees it', async () => {
    expect((await list(MEMBER, '/Project')).status).toBe(404);
    expect((await read(MEMBER, '/Project/docs/guide.md')).status).toBe(404);
    const root = (await (await list(MEMBER, '/')).json()) as { entries: Array<{ path: string }> };
    expect(root.entries.map((e) => e.path)).not.toContain('/Project');
  });

  test('flag off: nobody sees it, an account owner aside (the admin rule)', async () => {
    await setProject({ configVolume: false, made: true });
    expect((await list(READER, '/Project')).status).toBe(404);
    expect((await read(READER, '/Project/docs/guide.md')).status).toBe(404);
    expect((await list(OWNER, '/Project')).status).toBe(200);
    await setProject({ configVolume: true, made: true });
  });
});

describe('nobody shares /Project', () => {
  test('PUT /access answers 400 project_folder_not_shareable for the folder and paths in it; a folder outside it is shared', async () => {
    for (const path of ['/Project', '/Project/docs']) {
      const res = await share(OWNER, path);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code?: string }).code).toBe('project_folder_not_shareable');
    }
    expect((await share(OWNER, '/Shared/Notes')).status).toBe(200);
  });
});
