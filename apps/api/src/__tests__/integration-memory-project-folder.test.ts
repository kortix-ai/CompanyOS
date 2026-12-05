/**
 * Integration test (real local DB, fake Drive volume): workspace memory of a
 * project with the flag `config_volume` on is the project folder's
 * `/Project/Memory` (Config Volume Plan P6.2). It is the layer `company`
 * (scope `company`), with the rights of the project folder
 * (drives/project-folder.ts): `read` with `project.file.read`, `write` with
 * `project.file.write` and `project.gitops.push`; the admin rule and stored
 * grants never reach it. Before the import made the folder it reads as
 * empty and refuses writes. A project with the flag off has no `company`
 * layer, as before.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, memoryThreadLoads, projectSessions, projects, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { ensureProjectDrive } from '../drives/service';
import { PROJECT_ACTIONS } from '../iam/actions';
import { createPage, listPages, pageIdOf } from '../memory/files';
import { resolveLayer, type Viewer } from '../memory/layers';
import { searchMemory } from '../memory/search';
import { recordThreadLoad, threadUsage } from '../memory/thread-loads';
import { memoryTurnContext } from '../memory/turn-context';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { config } from '../config';
import { db } from '../shared/db';
import { FakeVolume } from './helpers/memory-fake-volume';

// This lane has no Platinum key; the fake volume stands in for the Drive, which needs one.
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

// One workspace per account: each project has its own.
const ACCOUNTS = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()] as const;
const FLAGGED = crypto.randomUUID();
const UNIMPORTED = crypto.randomUUID();
const UNFLAGGED = crypto.randomUUID();
const WRITER = crypto.randomUUID();
const READER = crypto.randomUUID();
const ADMIN = crypto.randomUUID();
const MOUNTED_THREAD = crypto.randomUUID();
const UNMOUNTED_THREAD = crypto.randomUUID();
const UNFLAGGED_THREAD = crypto.randomUUID();
const MADE = { made_at: '2026-12-05T00:00:00.000Z', git_sha: 'a'.repeat(40) };
const ON = { experimental: { config_volume: true } };
const at = (projectId: string, accountId: string, metadata: Record<string, unknown>) => ({ projectId, accountId, metadata });
const flagged = at(FLAGGED, ACCOUNTS[0], { ...ON, project_folder: MADE });
const unimported = at(UNIMPORTED, ACCOUNTS[1], ON);
const unflagged = at(UNFLAGGED, ACCOUNTS[2], { experimental: { drives: true } });

type Rights = { admin?: boolean; read?: boolean; write?: boolean };
/** A project member with the project rights the project folder follows; `admin` may change the project. */
const person = (userId: string, rights: Rights): Viewer => ({
  userId,
  may: async (action) => (action === 'write' ? !!rights.admin : true),
  projectRights: async (action) => (action === PROJECT_ACTIONS.PROJECT_FILE_READ ? !!(rights.read || rights.write) : !!rights.write),
});
const writer = () => person(WRITER, { write: true });
const reader = () => person(READER, { read: true });
/** A project admin with no repository file rights: the admin rule stops at the project folder. */
const admin = () => person(ADMIN, { admin: true });
const volume = new FakeVolume();

beforeAll(async () => {
  setVolumeOpsForTests(volume);
  const user = (id: string) => sql`(${id}::uuid, ${`pf-memory-${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`;
  await db.execute(sql`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ${sql.join([WRITER, READER, ADMIN].map(user), sql`, `)}`);
  await db.insert(accounts).values(ACCOUNTS.map((accountId) => ({ accountId, name: 'pf-memory' })));
  await db.insert(projects).values([flagged, unimported, unflagged].map((p) => ({ ...p, name: 'pf-memory', repoUrl: 'https://example.test/m.git' })));
  await db.insert(projectSessions).values([
    { sessionId: MOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, branchName: 'm', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNMOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, branchName: 'u', createdBy: READER, agentName: 'worker', visibility: 'project' },
    { sessionId: UNFLAGGED_THREAD, accountId: unflagged.accountId, projectId: UNFLAGGED, branchName: 'f', createdBy: WRITER, agentName: 'worker', visibility: 'project' },
  ]);
  const drive = await ensureProjectDrive(flagged.accountId, FLAGGED);
  const unflaggedDrive = await ensureProjectDrive(unflagged.accountId, UNFLAGGED);
  // The project folder as a session mounts it (`planSessionDrives`): `/Project` at /drives/project.
  const projectMount = (driveId: string) => ({ driveId, kind: 'project', mountPath: '/drives/project', readOnly: false, subdir: '/Project', role: 'drive' });
  await db.insert(sessionSandboxes).values([
    { sandboxId: crypto.randomUUID(), sessionId: MOUNTED_THREAD, accountId: flagged.accountId, projectId: FLAGGED, externalId: 'sandbox-pf-mounted', status: 'active', metadata: { driveMounts: [projectMount(drive.driveId)] } },
    { sandboxId: crypto.randomUUID(), sessionId: UNFLAGGED_THREAD, accountId: unflagged.accountId, projectId: UNFLAGGED, externalId: 'sandbox-pf-unflagged', status: 'active', metadata: { driveMounts: [projectMount(unflaggedDrive.driveId)] } },
  ]);
  // What the project folder import copied from git `memory/`.
  volume.put('/Project/Memory/MEMORY.md', '- [Conventions](conventions.md) — naming and review rules\n');
  volume.put('/Project/Memory/conventions.md', '# Conventions\n\nBranches are named after the ticket; reviews within a day.\n');
  volume.put('/Project/README.md', '# Repository readme\n\nNot memory.\n');
});

afterAll(async () => {
  setVolumeOpsForTests(null);
  await db.delete(projects).where(sql`${projects.projectId} = ANY(${`{${[FLAGGED, UNIMPORTED, UNFLAGGED].join(',')}}`}::uuid[])`);
  await db.delete(accounts).where(sql`${accounts.accountId} = ANY(${`{${ACCOUNTS.join(',')}}`}::uuid[])`);
  await db.execute(sql`DELETE FROM auth.users WHERE id = ANY(${`{${[WRITER, READER, ADMIN].join(',')}}`}::uuid[])`);
});

describe('a project with config_volume off', () => {
  test('has no workspace layer: 404 for everyone, whatever their rights; search and the turn never read /Project/Memory', async () => {
    for (const viewer of [writer(), reader(), admin(), person(ADMIN, { admin: true, write: true })]) {
      await expect(resolveLayer(unflagged, 'company', viewer)).rejects.toMatchObject({ status: 404, code: 'memory_not_found' });
    }
    expect((await searchMemory(unflagged, writer(), { q: 'branches', limit: 20 })).hits).toEqual([]);
    // Even a box that mounts a `/Project` folder lists no workspace memory with the flag off.
    expect(await memoryTurnContext(UNFLAGGED, UNFLAGGED_THREAD, WRITER)).toBeNull();
  });
});

describe('a flagged project the import made', () => {
  test('workspace memory is /Project/Memory with the project folder’s rights', async () => {
    const layer = await resolveLayer(flagged, 'company', writer());
    expect(layer).toMatchObject({ key: 'company', scope: 'company', spaceId: null, name: 'Workspace', root: '/Project/Memory', readOnly: false, canWrite: true });
    expect(await resolveLayer(flagged, 'company', reader())).toMatchObject({ root: '/Project/Memory', canWrite: false });
    // The admin rule stops at the project folder: an admin without file rights gets 404.
    await expect(resolveLayer(flagged, 'company', admin())).rejects.toMatchObject({ status: 404 });
    // A credential that carries no project rights (none passed) never reaches it.
    await expect(resolveLayer(flagged, 'company', { userId: WRITER, may: async () => true })).rejects.toMatchObject({ status: 404 });
  });

  test('its pages are the folder’s files, through the same Drive page code; the index is no page', async () => {
    const { pages } = await listPages(await resolveLayer(flagged, 'company', reader()));
    expect(pages.map((page) => [page.title, page.path, page.type])).toEqual([['Conventions', '/Project/Memory/conventions.md', 'other']]);
  });

  test('a writer’s page lands in /Project/Memory; a reader’s write is 403', async () => {
    const rel = await createPage(await resolveLayer(flagged, 'company', writer()), 'Writer', { type: 'decisions', title: 'Release train', body: 'Every Tuesday.' });
    expect(rel).toBe('decisions/release-train.md');
    expect(volume.files.get('/Project/Memory/decisions/release-train.md')?.text).toContain('# Release train\n\nEvery Tuesday.\n');
    await expect(createPage(await resolveLayer(flagged, 'company', reader()), 'Reader', { type: 'other', title: 'Nope' })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  test('search reads it for whoever reads the project folder, and only for them', async () => {
    const hits = (await searchMemory(flagged, reader(), { q: 'branches', limit: 20 })).hits;
    expect(hits.map((hit) => [hit.title, hit.layer_key, hit.scope, hit.layer_name])).toEqual([['Conventions', 'company', 'company', 'Workspace']]);
    expect((await searchMemory(flagged, admin(), { q: 'branches', limit: 20 })).hits).toEqual([]);
  });

  test('the turn lists it at the session’s mount of the project folder; a session that does not mount it gets no list', async () => {
    const turn = (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!;
    expect(turn.system).toContain('### Workspace: /drives/project/Memory/\n');
    expect(turn.system).toContain('- conventions (conventions.md)');
    expect(turn.system).not.toContain('MEMORY.md');
    expect(turn.system).not.toContain('README');
    expect(turn.loaded.map((layer) => [layer.layer_id, layer.scope])).toEqual([['company', 'company']]);
    expect(await memoryTurnContext(FLAGGED, UNMOUNTED_THREAD, READER)).toBeNull();
  });

  test('"Used memory" shows the workspace pages only to a person who reads the project folder', async () => {
    await recordThreadLoad(MOUNTED_THREAD, (await memoryTurnContext(FLAGGED, MOUNTED_THREAD, WRITER))!.loaded);
    expect((await db.select().from(memoryThreadLoads).where(eq(memoryThreadLoads.sessionId, MOUNTED_THREAD))).length).toBe(1);
    const usage = await threadUsage(MOUNTED_THREAD, READER, async () => true);
    expect(usage.layers.map((layer) => [layer.layer_key, layer.scope, layer.pages.map((p) => p.page_id).includes(pageIdOf('company', 'conventions.md'))])).toEqual([['company', 'company', true]]);
    expect((await threadUsage(MOUNTED_THREAD, ADMIN, async () => false)).layers).toEqual([]);
  });
});

describe('a flagged project the import has not made yet', () => {
  test('reads as empty memory, never another file in /Project/Memory, and refuses a write until the import ran', async () => {
    const drive = await ensureProjectDrive(unimported.accountId, UNIMPORTED);
    // A file someone put there before the import: not workspace memory (the import refuses `project_folder_taken`).
    volume.put('/Project/Memory/stray.md', '# Stray\n\nbranches\n');
    try {
      const layer = await resolveLayer(unimported, 'company', writer());
      expect(layer).toMatchObject({ root: '/Project/Memory', canWrite: false, drive: { driveId: drive.driveId } });
      expect((await listPages(layer)).pages).toEqual([]);
      expect((await searchMemory(unimported, writer(), { q: 'branches', limit: 20 })).hits).toEqual([]);
      await expect(createPage(layer, 'Writer', { type: 'other', title: 'Too early' })).rejects.toMatchObject({ status: 409, code: 'project_folder_not_imported' });
      expect(volume.files.has('/Project/Memory/too-early.md')).toBe(false);
      // Who reads it follows the project folder's rights even before the import.
      await expect(resolveLayer(unimported, 'company', admin())).rejects.toMatchObject({ status: 404 });
    } finally {
      volume.files.delete('/Project/Memory/stray.md');
    }
  });
});
