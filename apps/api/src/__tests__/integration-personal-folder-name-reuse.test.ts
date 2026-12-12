/**
 * Integration test (real local DB, real Drive routes, storage faked at the
 * volumes module): a new member is never given a `/Users/<name>` folder that
 * belonged to someone else, whatever happened to that person.
 *
 * `ensurePersonalFolder` names a person's own folder after their email handle.
 * A name counts as taken when any of these holds:
 * - a grant row of any principal names the folder or a path in it (live or the kept record);
 * - the audit trail shows a `system` `folder-manager` grant on it to another user;
 * - the folder exists on the drive's volume.
 * Each case below removes every trace but one, then a newcomer with the same
 * email handle asks for a folder: they get `<name>-2`, and the departed
 * person's files stay out of their reach. When the volume cannot answer, the
 * folder is named with the person's id (no one else can have had it), and
 * nothing blocks. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountMembers, accountMemberships, accounts, projects } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db, withDbTransaction } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

/** The fake volume: every path a write stored; a folder exists when a stored path is in it. */
const stored = new Map<string, string>();
let outageStats = 0;
const exists = (path: string) => stored.has(path) || [...stored.keys()].some((p) => p.startsWith(`${path}/`));
mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 16,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    stored.set(path, new TextDecoder().decode(body));
    return { path, size: body.byteLength };
  },
  readVolumeFile: async (_v: string, path: string) => {
    if (!stored.has(path)) throw new realVolumes.DriveStorageError(404, 'not found');
    return new Response(stored.get(path), { status: 200 });
  },
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => {
    // A storage outage for one handle: Platinum answers 503 (the volumes module's DriveStorageError).
    if (path.startsWith('/Users/reuse-outage-')) {
      outageStats += 1;
      throw new realVolumes.DriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'unavailable');
    }
    if (stored.has(path)) return { path, type: 'file', size: stored.get(path)!.length, mtime: 1 };
    if (exists(path)) return { path, type: 'dir', size: 0, mtime: 1 };
    throw new realVolumes.DriveStorageError(404, 'not found');
  },
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensurePersonalFolder, ensureProjectDrive, openVolumeFor, setFolderGrant } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const OFF = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: false } };
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const people: string[] = [];
let driveId = '';

async function seedUser(email: string, id: string = crypto.randomUUID()): Promise<string> {
  people.push(id);
  await db.execute(sql`
    INSERT INTO auth.users (id, email, instance_id, aud, role)
    VALUES (${id}::uuid, ${email}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  return id;
}

async function member(email: string): Promise<{ id: string; token: string }> {
  const id = await seedUser(email);
  await insertIntoView(db, accountMembers, { accountId: ACCOUNT, userId: id, accountRole: 'member' });
  clearAuthorizeCaches();
  return { id, token: (await createAccountToken({ accountId: ACCOUNT, userId: id, name: `reuse-${id.slice(0, 8)}` })).secretKey };
}

const content = (path: string) => `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`;
const as = (token: string, path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { Authorization: `Bearer ${token}` } });

/** A person who had their own folder, then left with no record kept: their grants and login are gone. */
async function departed(label: string, opts: { files: boolean }) {
  const handle = `reuse-${label}-${crypto.randomUUID().slice(0, 6)}`;
  const person = await member(`${handle}@example.test`);
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  const folder = await ensurePersonalFolder(drive, person.id);
  expect(folder).toBe(`/Users/${handle}`);
  if (opts.files) {
    expect((await as(person.token, content(`${folder}/notes.md`), { method: 'PUT', body: `private notes of ${label}` })).status).toBe(200);
    expect(exists(folder)).toBe(true);
  }
  // Grants cascaded away (no revoke written), the membership and the login deleted.
  await db.execute(sql`DELETE FROM kortix.role_assignments WHERE account_id = ${ACCOUNT}::uuid AND principal_id = ${person.id}::uuid`);
  await db.delete(accountMemberships).where(and(eq(accountMemberships.accountId, ACCOUNT), eq(accountMemberships.userId, person.id)));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ${person.id}::uuid`);
  clearAuthorizeCaches();
  return { handle, folder, drive };
}

/** The audit trail of the folder is gone too (retention, a lost write): the append-only table's maintenance switch. */
async function dropTrail(folder: string): Promise<void> {
  await withDbTransaction(async () => {
    await db.execute(sql`SELECT set_config('kortix.audit_maintenance', 'on', true)`);
    await db.execute(sql`
      DELETE FROM kortix.audit_events
       WHERE account_id = ${ACCOUNT}::uuid AND (after->>'object_id' = ${folder} OR before->>'object_id' = ${folder})`);
  });
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-personal-folder-name-reuse');
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await seedUser(`reuse-owner-${OWNER.slice(0, 8)}@example.test`, OWNER);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'personal-folder-name-reuse' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'personal-folder-name-reuse', repoUrl: 'https://example.test/reuse.git', metadata: OFF });
  await insertIntoView(db, accountMembers, { accountId: ACCOUNT, userId: OWNER, accountRole: 'owner' });
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`DELETE FROM auth.users WHERE id = ANY(${`{${people.join(',')}}`}::uuid[])`);
});

describe('a new member never gets a folder that belonged to someone else', () => {
  test('a deleted user whose grants cascaded away: the newcomer with their handle gets <name>-2 and none of their files', async () => {
    const gone = await departed('deleted', { files: true });
    const newcomer = await member(`${gone.handle}@other.example.test`);
    const theirs = await ensurePersonalFolder(gone.drive, newcomer.id);
    expect(theirs).toBe(`${gone.folder}-2`);
    // The departed person's files stay out of the newcomer's reach; their own folder works.
    expect((await as(newcomer.token, content(`${gone.folder}/notes.md`))).status).toBe(404);
    expect((await as(newcomer.token, content(`${theirs}/mine.md`), { method: 'PUT', body: 'mine' })).status).toBe(200);
    expect((await as(newcomer.token, content(`${theirs}/mine.md`))).status).toBe(200);
  });

  test('the audit trail is gone too: the folder on the volume keeps the name taken', async () => {
    const gone = await departed('volume', { files: true });
    await dropTrail(gone.folder);
    const newcomer = await member(`${gone.handle}@other.example.test`);
    expect(await ensurePersonalFolder(gone.drive, newcomer.id)).toBe(`${gone.folder}-2`);
  });

  test('no file was ever written: the audit trail keeps the name taken', async () => {
    const gone = await departed('trail', { files: false });
    const newcomer = await member(`${gone.handle}@other.example.test`);
    expect(await ensurePersonalFolder(gone.drive, newcomer.id)).toBe(`${gone.folder}-2`);
  });

  test("only another principal's grant on the folder is left (the owner's takeover): it keeps the name taken", async () => {
    const gone = await departed('takeover', { files: false });
    await setFolderGrant({ drive: gone.drive, path: gone.folder, principal: { type: 'user', id: OWNER }, level: 'manage', grantedBy: null, source: 'manual' });
    await dropTrail(gone.folder);
    const newcomer = await member(`${gone.handle}@other.example.test`);
    expect(await ensurePersonalFolder(gone.drive, newcomer.id)).toBe(`${gone.folder}-2`);
  });

  test('the volume cannot answer: the person still gets a folder, named with their id', async () => {
    const handle = `reuse-outage-${crypto.randomUUID().slice(0, 6)}`;
    const person = await member(`${handle}@example.test`);
    const res = await as(person.token, `/v1/drives?projectId=${PROJECT}`);
    expect(res.status).toBe(200);
    const folder = `/Users/${handle}-${person.id}`;
    expect(((await res.json()) as { drives: Array<{ personalFolder: string | null }> }).drives[0]?.personalFolder).toBe(folder);
    expect((await as(person.token, content(`${folder}/notes.md`), { method: 'PUT', body: 'mine' })).status).toBe(200);
    // Asked once (before the lock); under the lock the answer is reused, so the warning is logged once.
    expect(outageStats).toBe(1);
  });

  test('a name with no trace is given as it is', async () => {
    const fresh = await member(`reuse-fresh-${crypto.randomUUID().slice(0, 6)}@example.test`);
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const folder = await ensurePersonalFolder(drive, fresh.id);
    expect(folder).toMatch(/^\/Users\/reuse-fresh-[0-9a-f]{6}$/);
  });
});
