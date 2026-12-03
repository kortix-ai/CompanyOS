/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): who reaches the project folder `/Project` (Config Volume Plan
 * P6.1, drives/project-folder.ts). The project's import made the folder.
 * Nobody gains access through it.
 *
 * Sessions of the agent `helper` (`planSessionDrives`, the plan a box mounts),
 * each with its session credential minted as `mintSessionToken` mints it:
 * - flag `config_volume` off: no `/Project`, and the plan equals the plan of
 *   the same project before the import made the folder;
 * - read-write only when the session's change lands on the default branch
 *   without a person: it opens and self-merges its change request (it started
 *   from the default branch, and its actor and its grant hold
 *   `project.gitops.push` and `project.gitops.merge`), or the Git proxy takes
 *   its push of the default branch (`project.gitops.ref.any` and every
 *   kortix.yaml write permission, and a governed agent holds every grant);
 * - read-only when the file routes serve its reads (its token's actor holds
 *   `project.file.read`): a governed grant without merge, a session without a
 *   grant, which may only push its own branch, and a session that fails one
 *   check of read-write and passes every other;
 * - not mounted: no repository access, a revoked or expired token, a launcher
 *   who left the account, an actor without `project.file.read`;
 * - a session with several live credentials (one per box) mounts at the lowest;
 * - one slot, right after the person's own folder, before the agent's folders.
 * A session-bound credential reaches `/Project` through the Drive API at its
 * session's level, never by its person's rights, an owner's included.
 * People (`GET /v1/drives/:id/files`, `GET …/files/content`, by their own token):
 * - `project.file.read`: sees the folder and reads its bytes, at `read`;
 * - `project.file.write` with `project.gitops.push`: `write`; without push: `read`;
 * - without `project.file.read`: never sees it, a project admin included;
 *   with the flag off nobody does, an account owner included.
 * `/Project`, `/Project/Memory` and `/Project/Apps` are never deleted, moved or
 * renamed (400); what is in them follows the rules above.
 * Sharing: `PUT /v1/drives/:id/access` answers 400 `project_folder_not_shareable`
 * for the folder and every path in it, `GET` answers `grantable: false` there,
 * and a shared folder never moves into it (409 `project_folder_not_shareable`).
 * Restore: a project admin who cannot write `/Project` gets 403
 * `restore_crosses_project_folder`.
 * Artifacts (`/v1/projects/:id/artifacts…`) give nothing of `/Project` beyond
 * Files. A project admin who manages artifacts, public links included, but has
 * no file rights does not find one there shared with the whole project: it is
 * not listed, and read, content, history, pin, PATCH, save and delete answer
 * 404. The account owner, who may read it in Files, lists and reads it. A
 * session-bound credential saves at its session's level; with the flag off
 * nobody reaches it. Nothing in it is shared as an artifact: `POST
 * …/artifacts/share` and a PATCH to `project`, to `public` or to a new
 * recipient answer 400 `project_folder_not_shareable`; a rename and `private`
 * pass. The content server serves none of it: its view URL, public page and
 * metadata answer 404, while an artifact outside it is served. With the flag
 * off and no folder made, `/Project` is an ordinary folder and its public
 * artifact is served as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { AgentGrant } from '@kortix/db';

const { accountMembers, accountTokens, accounts, artifacts, iamRoleActions, iamRoles, projectMembers, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { createAccountToken, revokeAccountToken } = await import('../repositories/account-tokens');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { tokenCredential } = await import('../iam/actor');
const { MANIFEST_WRITE_ACTIONS } = await import('../projects/change-request-policy');
const { ensureProjectDrive, openVolumeFor, planSessionDrives, setFolderGrant } = await import('../drives/service');
const { deleteFromView, insertIntoView } = await import('./helpers/compat-views');
const { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } = await import('./helpers/config-import');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
/** A second project makes the account a legacy multi-project one: membership alone grants no project right there. */
const OTHER_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const READER = crypto.randomUUID();
const WRITER = crypto.randomUUID();
const HALF = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
/** A project admin (`project.write`) without file rights. */
const ADMIN = crypto.randomUUID();
/** May push the default branch: `project.gitops.ref.any` and every kortix.yaml write permission. */
const MAINTAINER = crypto.randomUUID();
/** Starts a session, then leaves the account. */
const GONE = crypto.randomUUID();
/** May merge, may not push. */
const MERGER = crypto.randomUUID();
/** A super-admin: `authorize` allows every action to a credential that acts as them, so only the routes' grant checks narrow their sessions. */
const SUPER = crypto.randomUUID();
/** A project admin (`project.write`) who publishes, edits and manages artifacts, public links included, without file rights. */
const PUBLISHER = crypto.randomUUID();
const HELPER = crypto.randomUUID();

/** Sessions of `helper`, by what their credential may do. */
const MERGES = crypto.randomUUID();
const PUSHES_MAIN = crypto.randomUUID();
const GOVERNED_READS = crypto.randomUUID();
const PUSHES = crypto.randomUUID();
const READS = crypto.randomUUID();
const BLIND = crypto.randomUUID();
const NO_REPO = crypto.randomUUID();
const REVOKED = crypto.randomUUID();
const LEFT = crypto.randomUUID();
const OWNER_OWN = crypto.randomUUID();
/** The maintainer's sessions with a second live credential, a colleague's: minted after the maintainer's, and before it. */
const SHARED = crypto.randomUUID();
const SHARED_LATE = crypto.randomUUID();
/** The key of the colleague's credential of `SHARED`. */
const SHARED_COLLEAGUE = `${SHARED}:colleague`;
/** Each fails one check of read-write and passes every other. */
const MERGES_NO_PUSH = crypto.randomUUID();
const MERGES_OTHER_BASE = crypto.randomUUID();
const ROLE_NO_MERGE = crypto.randomUUID();
const ROLE_NO_PUSH = crypto.randomUUID();
const GRANT_NO_MERGE = crypto.randomUUID();
const GRANT_NO_PUSH = crypto.randomUUID();
const PUSHES_MAIN_SHORT = crypto.randomUUID();
const GOVERNED_PUSHES_MAIN = crypto.randomUUID();
/** Mounts read-write until its only token expires. */
const EXPIRES = crypto.randomUUID();

const MADE = { made_at: '2026-12-03T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const GUIDE = '# Guide\n';
const grant = (permissions: string[]): AgentGrant => ({ agent: 'helper', permissions, connectors: [] });
/** Opens and self-merges its change request: lands on the default branch without a person. */
const MERGE_GRANT = grant(['project.gitops.read', 'project.gitops.push', 'project.gitops.merge', 'project.file.read']);
/** Pushes the default branch, folded with a launcher who may (no service account: launcher ∩ grant). */
const DEFAULT_PUSH_GRANT = grant(['project.gitops.read', 'project.file.read', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS]);

let driveId = '';
let volumeName = '';
const keys: Record<string, string> = {};
const tokenIds: Record<string, string> = {};

/** The project's flags and folder record, as the import and an operator leave them. */
async function setProject(state: { configVolume: boolean; made: boolean }) {
  await db
    .update(projects)
    .set({ metadata: { experimental: { shared_drives: true, config_volume: state.configVolume }, ...(state.made ? { project_folder: MADE } : {}) } })
    .where(eq(projects.projectId, PROJECT));
}

async function customRole(name: string, actions: readonly string[]): Promise<string> {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: ACCOUNT, key: `${name}-${roleId.slice(0, 8)}`, name, scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  return roleId;
}

async function person(userId: string, label: string, accountRole: 'owner' | 'member', projectRole?: string, opts: { superAdmin?: boolean } = {}) {
  await db.execute(
    sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES (${userId}::uuid, ${`${label}-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
  );
  await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole, ...(opts.superAdmin ? { isSuperAdmin: true } : {}) });
  if (projectRole) {
    await db.insert(roleAssignments).values({ accountId: ACCOUNT, principalType: 'user', principalId: userId, roleId: projectRole, scopeType: 'project', scopeId: PROJECT });
  }
  keys[userId] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `project-folder-${label}` })).secretKey;
}

/**
 * A private session of `helper` started by `createdBy`, and its credential as
 * `mintSessionToken` mints it: a governed grant names the agent's service
 * account; `folded` mints a grant without one (authorized as its launcher ∩ the grant).
 * `baseRef`: the branch it started from; without it, the column's default
 * `main`, which is the project's default branch.
 */
async function session(sessionId: string, createdBy: string, opts: { grant?: AgentGrant; folded?: boolean; metadata?: Record<string, unknown>; baseRef?: string } = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: `session/${sessionId}`,
    ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
    createdBy,
    visibility: 'private',
    origin: 'user',
    agentName: 'helper',
    metadata: opts.metadata ?? {},
  });
  const token = await createAccountToken({
    accountId: ACCOUNT,
    userId: createdBy,
    projectId: PROJECT,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: opts.grant ?? null,
    serviceAccountId: opts.grant && !opts.folded ? HELPER : null,
    onBehalfOfUserId: createdBy,
  });
  keys[sessionId] = token.secretKey;
  tokenIds[sessionId] = token.tokenId;
}

/**
 * A colleague's box for `sessionId`: `mintSessionToken` mints a token for
 * whoever asked for the box, and an older token of the session stays live.
 */
async function colleagueCredential(sessionId: string) {
  const token = await createAccountToken({
    accountId: ACCOUNT,
    userId: READER,
    projectId: PROJECT,
    sessionId,
    name: `Session ${sessionId.slice(0, 8)}`,
    agentGrant: DEFAULT_PUSH_GRANT,
    serviceAccountId: null,
    onBehalfOfUserId: READER,
  });
  keys[`${sessionId}:colleague`] = token.secretKey;
  tokenIds[`${sessionId}:colleague`] = token.tokenId;
}

const plan = (sessionId: string, bootingUserId: string, slots = 16) =>
  planSessionDrives({ accountId: ACCOUNT, projectId: PROJECT, sessionId, bootingUserId, agentName: 'helper', slots });
const projectMount = async (sessionId: string, bootingUserId: string) => (await plan(sessionId, bootingUserId)).mounts.find((m) => m.path === '/Project') ?? null;
/** `write`, `read` or null: how the session's box mounts `/Project`. */
const level = async (sessionId: string, bootingUserId: string) => {
  const mount = await projectMount(sessionId, bootingUserId);
  return mount ? (mount.readOnly ? 'read' : 'write') : null;
};
const as = (who: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>), Authorization: `Bearer ${keys[who]}` } });
const list = (who: string, path: string) => as(who, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}`);
const read = (who: string, path: string) => as(who, `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`);
const upload = (who: string, path: string, text: string) =>
  as(who, `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`, { method: 'PUT', body: text, headers: { 'content-type': 'application/octet-stream' } });
const remove = (who: string, path: string, recursive = false) =>
  as(who, `/v1/drives/${driveId}/files?path=${encodeURIComponent(path)}${recursive ? '&recursive=true' : ''}`, { method: 'DELETE' });
const move = (who: string, from: string, to: string) => as(who, `/v1/drives/${driveId}/files/move`, { method: 'POST', body: JSON.stringify({ from, to }) });
const share = (who: string, path: string) =>
  as(who, `/v1/drives/${driveId}/access`, { method: 'PUT', body: JSON.stringify({ path, principalType: 'agent', principalId: 'helper', level: 'read' }) });
const accessOf = (who: string, path: string) => as(who, `/v1/drives/${driveId}/access?path=${encodeURIComponent(path)}`);
const restore = (who: string, versionId: string) => as(who, `/v1/drives/${driveId}/restore`, { method: 'POST', body: JSON.stringify({ versionId }) });
const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;
const listed = async (res: Response) => (await res.json()) as { access: string; entries: Array<{ path: string; type: string }> };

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
  const admin = await customRole('project-admin', ['project.read', 'project.write']);
  const maintains = await customRole('maintainer', ['project.read', 'project.file.read', 'project.gitops.read', 'project.gitops.push', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS]);
  const merges = await customRole('merger', ['project.read', 'project.file.read', 'project.gitops.read', 'project.gitops.merge']);
  const publishes = await customRole('artifact-admin', ['project.read', 'project.write', 'project.artifact.read', 'project.artifact.write', 'project.artifact.manage', 'project.artifact.public']);
  await person(OWNER, 'owner', 'owner');
  await person(READER, 'reader', 'member', reads);
  await person(WRITER, 'writer', 'member', writes);
  await person(HALF, 'editor', 'member', half);
  await person(MEMBER, 'member', 'member');
  await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' });
  await person(ADMIN, 'admin', 'member', admin);
  await person(MAINTAINER, 'maintainer', 'member', maintains);
  await person(GONE, 'gone', 'member', writes);
  await person(MERGER, 'merger', 'member', merges);
  await person(SUPER, 'super', 'owner', undefined, { superAdmin: true });
  await person(PUBLISHER, 'publisher', 'member', publishes);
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
  volumeName = drive.platinumVolumeName;
  await openVolumeFor(drive);
  putFakeFile(volumeName, '/Project/docs/guide.md', Buffer.from(GUIDE));
  putFakeFile(volumeName, '/Project/Memory/notes.md', Buffer.from('# Notes\n'));
  await setFolderGrant({ drive, path: '/Shared/Reports', principal: { type: 'agent', id: HELPER }, level: 'write', grantedBy: OWNER });
  await session(MERGES, WRITER, { grant: MERGE_GRANT });
  await session(PUSHES_MAIN, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
  await session(SHARED, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
  await colleagueCredential(SHARED);
  await colleagueCredential(SHARED_LATE);
  await session(SHARED_LATE, MAINTAINER, { grant: DEFAULT_PUSH_GRANT, folded: true });
  await session(GOVERNED_READS, WRITER, { grant: grant(['project.gitops.read', 'project.file.read']) });
  await session(PUSHES, WRITER);
  await session(READS, READER);
  await session(BLIND, WRITER, { grant: grant(['project.gitops.read']) });
  await session(NO_REPO, WRITER, { grant: MERGE_GRANT, metadata: { repository_access: false } });
  await session(REVOKED, WRITER, { grant: MERGE_GRANT });
  await session(LEFT, GONE, { grant: MERGE_GRANT });
  await session(OWNER_OWN, OWNER);
  await session(MERGES_NO_PUSH, WRITER, { grant: grant(['project.gitops.read', 'project.gitops.merge', 'project.file.read']) });
  await session(MERGES_OTHER_BASE, WRITER, { grant: MERGE_GRANT, baseRef: 'dev' });
  await session(ROLE_NO_MERGE, WRITER, { grant: MERGE_GRANT, folded: true });
  await session(ROLE_NO_PUSH, MERGER, { grant: MERGE_GRANT, folded: true });
  await session(GRANT_NO_MERGE, SUPER, { grant: grant(['project.gitops.read', 'project.gitops.push', 'project.file.read']), folded: true });
  await session(GRANT_NO_PUSH, SUPER, { grant: grant(['project.gitops.read', 'project.gitops.merge', 'project.file.read']), folded: true });
  await session(PUSHES_MAIN_SHORT, MAINTAINER, { grant: grant(['project.gitops.read', 'project.file.read', 'project.gitops.ref.any', ...MANIFEST_WRITE_ACTIONS.slice(1)]), folded: true });
  await session(GOVERNED_PUSHES_MAIN, MAINTAINER, { grant: DEFAULT_PUSH_GRANT });
  await session(EXPIRES, WRITER, { grant: MERGE_GRANT });
  // A session credential authenticates only while its box is provisioning or active.
  for (const sessionId of [OWNER_OWN, SHARED]) {
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
  }
});

afterAll(async () => {
  removeFakePlatinum();
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(artifacts).where(eq(artifacts.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const userId of [OWNER, READER, WRITER, HALF, MEMBER, ADMIN, MAINTAINER, GONE, MERGER, SUPER, PUBLISHER]) await db.execute(sql`DELETE FROM auth.users WHERE id = ${userId}::uuid`);
});

describe('a session mounts /Project at the level its credential has today', () => {
  test('the credentials are minted like production: a governed grant acts as the agent, a folded one as its launcher', async () => {
    expect(await tokenCredential(tokenIds[MERGES]!, ACCOUNT, MERGES)).toMatchObject({ kind: 'agent_session', serviceAccountId: HELPER, agentPrincipal: true });
    expect(await tokenCredential(tokenIds[PUSHES_MAIN]!, ACCOUNT, PUSHES_MAIN)).toMatchObject({ kind: 'pat' });
    expect(await tokenCredential(tokenIds[PUSHES]!, ACCOUNT, PUSHES)).toMatchObject({ kind: 'pat' });
  });

  test('flag off: no /Project, and the plan is the plan before the import made the folder', async () => {
    await setProject({ configVolume: false, made: false });
    const before = await plan(MERGES, WRITER);
    await setProject({ configVolume: false, made: true });
    const after = await plan(MERGES, WRITER);
    expect(after.mounts.map((m) => m.path)).not.toContain('/Project');
    expect(after).toEqual({ ...before, projectFolderMade: true });
    await setProject({ configVolume: true, made: true });
  });

  test('read-write: an explicit project.gitops.merge grant, or the right to push the default branch', async () => {
    expect(await projectMount(MERGES, WRITER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: false });
    expect(await level(PUSHES_MAIN, MAINTAINER)).toBe('write');
  });

  test('read-only: no merge grant and no default-branch push, whatever the launcher may push', async () => {
    expect(await projectMount(GOVERNED_READS, WRITER)).toMatchObject({ path: '/Project', mountPath: '/drives/project', readOnly: true });
    // No grant: the session pushes only its own branch, and a person merges its change.
    expect(await level(PUSHES, WRITER)).toBe('read');
    expect(await level(READS, READER)).toBe('read');
  });

  // One case per check of read-write: each session fails that check alone.
  test.each([
    ['a merge grant without project.gitops.push cannot open its change request', MERGES_NO_PUSH, WRITER],
    ['a session started from another branch merges its change request there', MERGES_OTHER_BASE, WRITER],
    ["the merge grant, on a launcher's role without project.gitops.merge", ROLE_NO_MERGE, WRITER],
    ["the merge grant, on a launcher's role without project.gitops.push", ROLE_NO_PUSH, MERGER],
    ['a grant without project.gitops.merge, on an actor that holds every action', GRANT_NO_MERGE, SUPER],
    ['a grant without project.gitops.push, on an actor that holds every action', GRANT_NO_PUSH, SUPER],
    ['project.gitops.ref.any without one kortix.yaml write permission', PUSHES_MAIN_SHORT, MAINTAINER],
    ['a governed agent that may push the default branch but does not hold every grant', GOVERNED_PUSHES_MAIN, MAINTAINER],
  ])('read-only: %s', async (_case, sessionId, launcher) => {
    expect(await level(sessionId, launcher)).toBe('read');
  });

  test('not mounted: no repository access, an actor without project.file.read', async () => {
    expect(await level(NO_REPO, WRITER)).toBeNull();
    expect(await level(BLIND, WRITER)).toBeNull();
  });

  test('not mounted: its only token expired', async () => {
    expect(await level(EXPIRES, WRITER)).toBe('write');
    await db.update(accountTokens).set({ expiresAt: sql`now() - interval '1 hour'` }).where(eq(accountTokens.tokenId, tokenIds[EXPIRES]!));
    expect(await level(EXPIRES, WRITER)).toBeNull();
  });

  test('not mounted: its token revoked', async () => {
    expect(await level(REVOKED, WRITER)).toBe('write');
    expect(await revokeAccountToken(tokenIds[REVOKED]!, ACCOUNT)).toBe(true);
    clearAuthorizeCaches();
    expect(await level(REVOKED, WRITER)).toBeNull();
  });

  test('not mounted: its launcher left the account', async () => {
    expect(await level(LEFT, GONE)).toBe('write');
    // Their membership and roles go; their session's credential stays active.
    await deleteFromView(db, accountMembers, sql`user_id = ${GONE}::uuid`);
    await db.delete(roleAssignments).where(eq(roleAssignments.principalId, GONE));
    clearAuthorizeCaches();
    // Their own folder and /Project leave the plan; the folder granted to the agent stays.
    expect((await plan(LEFT, GONE)).mounts.map((m) => m.path)).toEqual(['/Shared/Reports']);
  });

  test('flag on but no folder made yet: not mounted', async () => {
    await setProject({ configVolume: true, made: false });
    expect(await projectMount(MERGES, WRITER)).toBeNull();
    await setProject({ configVolume: true, made: true });
  });

  test("one slot, right after the person's own folder and before the agent's folders", async () => {
    const two = await plan(MERGES, WRITER, 2);
    expect(two.mounts.map((m) => [m.path.startsWith('/Users/') ? 'own' : m.path, m.mountPath])).toEqual([
      ['own', '/drives/me'],
      ['/Project', '/drives/project'],
    ]);
    expect(two.skipped).toEqual(['/Shared/Reports']);
    const three = await plan(MERGES, WRITER, 3);
    expect(three.mounts.map((m) => (m.path.startsWith('/Users/') ? 'own' : m.path))).toEqual(['own', '/Project', '/Shared/Reports']);
  });

  test("a session-bound credential gets its session's level through the Drive API, never its person's rights", async () => {
    // The owner as a person writes /Project; their session without a grant mounts it read-only.
    expect((await listed(await list(OWNER, '/Project'))).access).toBe('write');
    expect(await level(OWNER_OWN, OWNER)).toBe('read');
    const res = await list(OWNER_OWN, '/Project');
    expect(res.status).toBe(200);
    expect((await listed(res)).access).toBe('read');
    expect((await upload(OWNER_OWN, '/Project/docs/session.md', 'from a session\n')).status).toBe(403);
    expect(headOf(platinum.volumes.get(volumeName)!).files.has('/Project/docs/session.md')).toBe(false);
  });

  test("two live credentials, minted in either order: the lower one decides, so a colleague's token never lifts another's", async () => {
    // Alone, the maintainer's credential pushes the default branch (as PUSHES_MAIN); the colleague's only reads.
    expect(await level(SHARED, MAINTAINER)).toBe('read');
    expect(await level(SHARED_LATE, MAINTAINER)).toBe('read');
    for (const who of [SHARED, SHARED_COLLEAGUE]) {
      const res = await list(who, '/Project');
      expect(res.status).toBe(200);
      expect((await listed(res)).access).toBe('read');
      expect((await upload(who, '/Project/docs/shared.md', 'from a shared session\n')).status).toBe(403);
    }
    expect(headOf(platinum.volumes.get(volumeName)!).files.has('/Project/docs/shared.md')).toBe(false);
    // The colleague's token revoked: the maintainer's credential alone decides.
    expect(await revokeAccountToken(tokenIds[SHARED_COLLEAGUE]!, ACCOUNT)).toBe(true);
    clearAuthorizeCaches();
    expect(await level(SHARED, MAINTAINER)).toBe('write');
  });
});

describe('a person sees /Project by their project rights', () => {
  test('project.file.read: sees the folder at read and reads its bytes', async () => {
    const res = await list(READER, '/Project');
    expect(res.status).toBe(200);
    const body = await listed(res);
    expect(body.access).toBe('read');
    expect(body.entries.map((e) => `${e.type} ${e.path}`).sort()).toEqual(['dir /Project/Memory', 'dir /Project/docs']);
    const file = await read(READER, '/Project/docs/guide.md');
    expect(file.status).toBe(200);
    expect(await file.text()).toBe(GUIDE);
    const root = await listed(await list(READER, '/'));
    expect(root.entries.map((e) => e.path)).toContain('/Project');
  });

  test('file write with git push: write; file write without git push: read', async () => {
    expect((await listed(await list(WRITER, '/Project'))).access).toBe('write');
    expect((await listed(await list(HALF, '/Project'))).access).toBe('read');
  });

  test('without project.file.read: never sees it, a project admin included', async () => {
    for (const who of [MEMBER, ADMIN]) {
      expect((await list(who, '/Project')).status).toBe(404);
      expect((await read(who, '/Project/docs/guide.md')).status).toBe(404);
      const root = await listed(await list(who, '/'));
      expect(root.entries.map((e) => e.path)).not.toContain('/Project');
    }
    // The admin rule still reaches every other folder.
    expect(((await (await accessOf(ADMIN, '/Shared/Reports')).json()) as { access: string }).access).toBe('manage');
  });

  test('flag off: nobody sees it, an account owner included', async () => {
    await setProject({ configVolume: false, made: true });
    for (const who of [READER, OWNER]) {
      expect((await list(who, '/Project')).status).toBe(404);
      expect((await read(who, '/Project/docs/guide.md')).status).toBe(404);
    }
    await setProject({ configVolume: true, made: true });
  });
});

describe('the folder itself stays; its content follows its access', () => {
  test('/Project, /Project/Memory and /Project/Apps are never deleted, moved or renamed', async () => {
    for (const path of ['/Project', '/Project/Memory', '/Project/Apps']) {
      expect((await remove(WRITER, path, true)).status).toBe(400);
      expect((await move(WRITER, path, `${path}-renamed`)).status).toBe(400);
    }
    expect((await move(OWNER, '/Project', '/Elsewhere')).status).toBe(400);
    const files = headOf(platinum.volumes.get(volumeName)!).files;
    expect([...files.keys()].filter((p) => p.startsWith('/Project/')).sort()).toEqual(['/Project/Memory/notes.md', '/Project/docs/guide.md']);
  });

  test('what is in them is written, renamed and deleted by a person who may write it', async () => {
    expect((await upload(WRITER, '/Project/Memory/drafts/today.md', 'today\n')).status).toBe(200);
    expect((await move(WRITER, '/Project/Memory/drafts', '/Project/Memory/notes-2026')).status).toBe(200);
    expect((await read(WRITER, '/Project/Memory/notes-2026/today.md')).status).toBe(200);
    expect((await remove(WRITER, '/Project/Memory/notes-2026', true)).status).toBe(204);
    // Read-only people do none of it.
    expect((await upload(HALF, '/Project/Memory/drafts/today.md', 'today\n')).status).toBe(403);
    expect((await remove(READER, '/Project/Memory/notes.md')).status).toBe(403);
  });
});

describe('nobody shares /Project', () => {
  test('PUT /access answers 400 project_folder_not_shareable for the folder and paths in it; a folder outside it is shared', async () => {
    for (const path of ['/Project', '/Project/docs']) {
      const res = await share(OWNER, path);
      expect(res.status).toBe(400);
      expect(await codeOf(res)).toBe('project_folder_not_shareable');
    }
    expect((await share(OWNER, '/Shared/Notes')).status).toBe(200);
  });

  test('GET /access answers grantable: false for the folder and paths in it', async () => {
    for (const [path, grantable] of [
      ['/Project', false],
      ['/Project/docs', false],
      ['/Shared/Reports', true],
    ] as const) {
      const res = await accessOf(OWNER, path);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { grantable: boolean }).grantable).toBe(grantable);
    }
  });

  test('a shared folder never moves into it (409 project_folder_not_shareable); an unshared one does', async () => {
    const res = await move(OWNER, '/Shared/Reports', '/Project/Reports');
    expect(res.status).toBe(409);
    expect(await codeOf(res)).toBe('project_folder_not_shareable');
    expect((await upload(OWNER, '/Shared/Plain/a.md', 'a\n')).status).toBe(200);
    expect((await move(OWNER, '/Shared/Plain', '/Project/Plain')).status).toBe(200);
  });
});

describe('a restore rewrites /Project', () => {
  test('a project admin who cannot write /Project gets 403 restore_crosses_project_folder; one who can restores', async () => {
    const head = headOf(platinum.volumes.get(volumeName)!).id;
    const refused = await restore(ADMIN, head);
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('restore_crosses_project_folder');
    expect((await restore(OWNER, head)).status).toBe(204);
  });
});

describe('an artifact gives nothing of /Project beyond Files', () => {
  const HANDBOOK = '/Project/Handbook';
  /** Shared with the whole project, before Kortix owned the folder, by a person who may write it. */
  let handbookId = '';
  /** A public artifact outside `/Project`. */
  let outsideId = '';
  const route = (artifactId: string, rest = '') => `/v1/projects/${PROJECT}/artifacts/${artifactId}${rest}`;
  const listedIds = async (who: string) => {
    const res = await as(who, `/v1/projects/${PROJECT}/artifacts`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { artifacts: Array<{ artifact_id: string }> }).artifacts.map((a) => a.artifact_id);
  };
  const shareArtifact = (who: string, path: string) => as(who, `/v1/projects/${PROJECT}/artifacts/share`, { method: 'POST', body: JSON.stringify({ path }) });
  const saveArtifact = (who: string, text: string) => as(who, route(handbookId), { method: 'PUT', body: JSON.stringify({ files: { 'index.md': { content: text } } }) });
  const patchArtifact = (who: string, patch: Record<string, unknown>) => as(who, route(handbookId), { method: 'PATCH', body: JSON.stringify(patch) });
  const handbook = () => Buffer.from(headOf(platinum.volumes.get(volumeName)!).files.get(`${HANDBOOK}/index.md`)!.bytes).toString();
  const sharing = async () =>
    (await db.select({ visibility: artifacts.visibility, sharedWith: artifacts.sharedWithUserIds }).from(artifacts).where(eq(artifacts.artifactId, handbookId)))[0];
  const setVisibility = (artifactId: string, visibility: 'project' | 'public') => db.update(artifacts).set({ visibility }).where(eq(artifacts.artifactId, artifactId));
  /** The status the unauthenticated content server answers: a view URL (`/s/…`), a public page (`/p/…`), its metadata (`/meta/…`). */
  const served = async (url: string) => [url, (await app.request(url)).status];
  const viewUrl = async (artifactId: string) => ((await (await as(OWNER, route(artifactId))).json()) as { view_url: string }).view_url;

  beforeAll(async () => {
    putFakeFile(volumeName, `${HANDBOOK}/index.md`, Buffer.from('# Handbook\n'));
    putFakeFile(volumeName, '/Shared/Brief/index.md', Buffer.from('# Brief\n'));
    putFakeFile(volumeName, '/Shared/Outside/index.md', Buffer.from('# Outside\n'));
    const rows = await db
      .insert(artifacts)
      .values([
        { projectId: PROJECT, accountId: ACCOUNT, driveId, root: HANDBOOK, entry: 'index.md', folder: true, title: 'Handbook', type: 'doc', visibility: 'project', createdByUserId: WRITER },
        { projectId: PROJECT, accountId: ACCOUNT, driveId, root: '/Shared/Outside', entry: 'index.md', folder: true, title: 'Outside', type: 'doc', visibility: 'public', createdByUserId: WRITER },
      ])
      .returning();
    handbookId = rows.find((r) => r.root === HANDBOOK)!.artifactId;
    outsideId = rows.find((r) => r.root === '/Shared/Outside')!.artifactId;
  });

  test('artifact rights without file rights: a /Project artifact shared with the project is not listed, and every route answers 404', async () => {
    expect(await listedIds(PUBLISHER)).not.toContain(handbookId);
    const calls: Array<[string, string, unknown]> = [
      ['GET', '', undefined],
      ['GET', '/content', undefined],
      ['GET', '/versions', undefined],
      ['PUT', '/pin', undefined],
      ['PATCH', '', { visibility: 'public' }],
      ['PUT', '', { files: { 'index.md': { content: '# Rewritten\n' } } }],
      ['DELETE', '', undefined],
    ];
    for (const [method, rest, body] of calls) {
      const res = await as(PUBLISHER, route(handbookId, rest), { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect([method, rest, res.status]).toEqual([method, rest, 404]);
    }
    // Nothing changed: the bytes, the sharing, the row.
    expect(handbook()).toBe('# Handbook\n');
    expect(await sharing()).toEqual({ visibility: 'project', sharedWith: [] });
    const shared = await shareArtifact(PUBLISHER, HANDBOOK);
    expect(shared.status).toBe(404);
    expect(await codeOf(shared)).toBe('not_found');
    // Outside /Project the admin rule still reaches: the publisher shares a folder there, and lists it.
    const brief = await shareArtifact(PUBLISHER, '/Shared/Brief');
    expect(brief.status).toBe(201);
    expect(await listedIds(PUBLISHER)).toContain(((await brief.json()) as { artifact_id: string }).artifact_id);
  });

  test('who may read it in Files finds it: the account owner lists and reads it', async () => {
    expect(await listedIds(OWNER)).toContain(handbookId);
    const res = await as(OWNER, route(handbookId));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { path: string }).path).toBe(HANDBOOK);
  });

  test('a person who may write /Project shares nothing in it either: 400 project_folder_not_shareable', async () => {
    const refused = await shareArtifact(OWNER, HANDBOOK);
    expect(refused.status).toBe(400);
    expect(await codeOf(refused)).toBe('project_folder_not_shareable');
  });

  test('its sharing only narrows: project, public or a new recipient answers 400 project_folder_not_shareable; a rename and private pass', async () => {
    try {
      for (const patch of [{ visibility: 'public' }, { visibility: 'project' }, { shared_with_user_ids: [READER] }]) {
        const refused = await patchArtifact(OWNER, patch);
        expect([patch, refused.status, await codeOf(refused)]).toEqual([patch, 400, 'project_folder_not_shareable']);
      }
      expect(await sharing()).toEqual({ visibility: 'project', sharedWith: [] });
      expect((await patchArtifact(OWNER, { title: 'Handbook (old)' })).status).toBe(200);
      expect((await patchArtifact(OWNER, { visibility: 'private' })).status).toBe(200);
      expect(await sharing()).toEqual({ visibility: 'private', sharedWith: [] });
    } finally {
      await setVisibility(handbookId, 'project');
    }
  });

  test("a session-bound credential saves at its session's level, never its person's: the owner's session is refused, the owner saves", async () => {
    expect(await level(OWNER_OWN, OWNER)).toBe('read');
    const refused = await saveArtifact(OWNER_OWN, '# From a session\n');
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe('artifact_read_only');
    expect(handbook()).toBe('# Handbook\n');
    expect((await saveArtifact(OWNER, '# From the owner\n')).status).toBe(200);
    expect(handbook()).toBe('# From the owner\n');
  });

  test('the content server serves nothing in /Project: its view URL, public page and metadata answer 404; outside it they serve', async () => {
    // Made public before Kortix owned the folder.
    await setVisibility(handbookId, 'public');
    try {
      for (const url of [await viewUrl(handbookId), `/v1/artifacts/p/${handbookId}/`, `/v1/artifacts/meta/${handbookId}`]) {
        expect(await served(url)).toEqual([url, 404]);
      }
      for (const url of [await viewUrl(outsideId), `/v1/artifacts/p/${outsideId}/`, `/v1/artifacts/meta/${outsideId}`]) {
        expect(await served(url)).toEqual([url, 200]);
      }
    } finally {
      await setVisibility(handbookId, 'project');
    }
  });

  test('flag off and no folder made: /Project is an ordinary folder, and its public artifact is served and listed as before', async () => {
    await setProject({ configVolume: false, made: false });
    await setVisibility(handbookId, 'public');
    try {
      for (const url of [`/v1/artifacts/p/${handbookId}/`, `/v1/artifacts/meta/${handbookId}`]) {
        expect(await served(url)).toEqual([url, 200]);
      }
      expect(await listedIds(PUBLISHER)).toContain(handbookId);
    } finally {
      await setVisibility(handbookId, 'project');
      await setProject({ configVolume: true, made: true });
    }
  });

  test('flag off after the import: nobody reaches /Project through an artifact, an account owner included (404)', async () => {
    await setProject({ configVolume: false, made: true });
    try {
      expect((await as(OWNER, route(handbookId))).status).toBe(404);
      expect((await saveArtifact(OWNER, '# Flag off\n')).status).toBe(404);
      expect(handbook()).toBe('# From the owner\n');
    } finally {
      await setProject({ configVolume: true, made: true });
    }
  });
});
