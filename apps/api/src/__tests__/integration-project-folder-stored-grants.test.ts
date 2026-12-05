/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): once the project folder import made `/Project` (Config Volume Plan
 * P6.1, drives/project-folder.ts), a stored folder grant on a path in it
 * counts for nothing. Only the level Kortix computes from repository access
 * reaches the folder (folders.ts `grantCounts`). The row stays stored. The
 * world is `helpers/project-folder-access.ts`: `READER` may read the
 * repository, so `READS`, their session of the agent `helper`, mounts
 * `/Project` read-only.
 *
 * The routes refuse such a grant (`PUT /v1/drives/:id/access` answers 400
 * `project_folder_not_shareable`, a move into the folder 409). Each case writes
 * the row the way the share route (`setFolderGrant`) or a folder move
 * (`moveFolderGrants`) stores it, so the rule holds for any stored row:
 * - a write grant of `helper` on `/Project`, or on a folder in it: the
 *   session's box mounts `/Project` read-only and nothing in it read-write,
 *   its Files write answers 403, the listing shows the folder at `read` and
 *   unshared, and neither the agent's mount list nor the session's shared
 *   Drives name a folder in `/Project`;
 * - a grant that a folder move carried into `/Project`: the same, and the
 *   listing shows no folder for it;
 * - the same grant outside `/Project` counts;
 * - before the import made the folder, with `config_volume` off, a grant on
 *   `/Project` counts as before.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  ACCOUNT,
  as,
  driveId,
  HELPER,
  installProjectFolderAccessSuite,
  list,
  OWNER,
  plan,
  PROJECT,
  READER,
  READS,
  setProject,
  upload,
  volumeName,
} from './helpers/project-folder-access';

const { sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { getDrive, removeFolderGrant, setFolderGrant } = await import('../drives/service');
const { moveFolderGrants } = await import('../drives/queries');
const { pathWithinFolder } = await import('../drives/folders');
const { headOf, platinum } = await import('./helpers/config-import');

installProjectFolderAccessSuite('project-folder-stored-grants');

beforeAll(async () => {
  // A session credential authenticates only while its box is provisioning or active.
  await db.insert(sessionSandboxes).values({ sandboxId: READS, sessionId: READS, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
});

/** The grants a case stored: removed after it, and the folder record set back to made with the flag on. */
const stored: string[] = [];

afterEach(async () => {
  const drive = (await getDrive(driveId))!;
  for (const grantId of stored.splice(0)) await removeFolderGrant(drive, grantId);
  await setProject({ configVolume: true, made: true });
});

/** A grant of `helper` on `path`, stored as the share route stores it. */
async function storeGrant(path: string): Promise<void> {
  const drive = (await getDrive(driveId))!;
  stored.push(await setFolderGrant({ drive, path, principal: { type: 'agent', id: HELPER }, level: 'write', grantedBy: OWNER }));
}

/** The mounts of `READS`'s box in `/Project`, as `[path, readOnly]`. */
async function projectMounts(): Promise<Array<[string, boolean]>> {
  return (await plan(READS, READER)).mounts.filter((m) => pathWithinFolder(m.path, '/Project')).map((m) => [m.path, m.readOnly]);
}

/** `READS` writes `path` through the Files routes: the status, and whether storage holds the file after. */
async function sessionWrites(path: string): Promise<{ status: number; written: boolean }> {
  const res = await upload(READS, path, 'from a session\n');
  return { status: res.status, written: headOf(platinum.volumes.get(volumeName)!).files.has(path) };
}

type Entry = { path: string; access: string; shared?: boolean };

async function listing(path: string): Promise<{ access: string; entries: Entry[] }> {
  const res = await list(READS, path);
  expect(res.status).toBe(200);
  return (await res.json()) as { access: string; entries: Entry[] };
}

/** The folders a new session of `helper` mounts, as `READER` sees the list. */
async function agentMountPaths(): Promise<string[]> {
  const res = await as(READER, `/v1/drives/${driveId}/agents/helper/mounts`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { mounts: Array<{ path: string }> }).mounts.map((m) => m.path);
}

/** The shared Drives the drive list names for `READS`. */
async function sharedWithSession(): Promise<string[]> {
  const res = await as(READS, `/v1/drives?projectId=${PROJECT}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { drives: Array<{ sharedWithMe: Array<{ path: string }> }> }).drives[0]!.sharedWithMe.map((d) => d.path);
}

const inProject = (paths: string[]) => paths.filter((p) => pathWithinFolder(p, '/Project'));

describe('a stored grant on a path in /Project counts for nothing once the import made the folder', () => {
  test('a write grant on /Project: the box mounts it read-only, a Files write answers 403, and no list names it', async () => {
    await storeGrant('/Project');
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/docs/stored-grant.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project')).access).toBe('read');
    expect(inProject(await agentMountPaths())).toEqual([]);
    expect(inProject(await sharedWithSession())).toEqual([]);
  });

  test('a write grant on a folder in /Project: nothing in /Project mounts read-write, and the folder lists at read, unshared', async () => {
    await storeGrant('/Project/docs');
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/docs/stored-grant.md')).toEqual({ status: 403, written: false });
    const docs = (await listing('/Project')).entries.find((e) => e.path === '/Project/docs');
    expect(docs).toMatchObject({ access: 'read' });
    expect(docs?.shared).toBeUndefined();
    expect(inProject(await agentMountPaths())).toEqual([]);
    expect(inProject(await sharedWithSession())).toEqual([]);
  });

  test('a grant that a folder move carried into /Project counts for nothing, and the listing shows no folder for it', async () => {
    await storeGrant('/Team');
    const drive = (await getDrive(driveId))!;
    expect(await moveFolderGrants(drive, '/Team', '/Project/Team')).toBe(true);
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/Team/moved.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project')).entries.map((e) => e.path)).not.toContain('/Project/Team');
    expect(inProject(await agentMountPaths())).toEqual([]);
  });

  test('the same grant outside /Project counts', async () => {
    await storeGrant('/Project/docs');
    await storeGrant('/Team');
    const mounts = (await plan(READS, READER)).mounts;
    expect(mounts.find((m) => m.path === '/Team')).toMatchObject({ readOnly: false });
    expect(await sessionWrites('/Team/outside.md')).toEqual({ status: 200, written: true });
    expect(await sharedWithSession()).toContain('/Team');
  });
});

describe('before the import made the folder, a grant on /Project counts as before', () => {
  test('config_volume off and no folder record: the grant mounts /Project read-write and the Files write lands', async () => {
    await setProject({ configVolume: false, made: false });
    await storeGrant('/Project');
    expect(await projectMounts()).toEqual([['/Project', false]]);
    expect(await sessionWrites('/Project/docs/before-import.md')).toEqual({ status: 200, written: true });
    expect((await listing('/Project')).access).toBe('write');
  });
});
