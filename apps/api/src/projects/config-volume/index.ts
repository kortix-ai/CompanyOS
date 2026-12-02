/**
 * The config volume of a workspace (Config Volume Plan P3.1): one Platinum
 * block volume per project, named `kc-<project id>`, that holds the
 * workspace's config. Each save is one version, with who it was for and why.
 *
 * This module creates the volume and its `kortix.config_volumes` row, saves a
 * change, reads a file or a tree at a version, lists versions and restores.
 * Nothing calls it in production yet: the volume `ConfigSource` (P3.4), the
 * import (P3.2) and the cache (P3.3) build on it, behind the `config_volume`
 * flag. It checks no flag itself.
 *
 * The head: `head_version_id` in Postgres is the version the API serves.
 * Platinum's head is the truth it follows. A save moves the Postgres head in
 * the step that learns the save landed. When that update fails, the save
 * still answers `applied` (it did land), and {@link readConfigHead} heals the
 * head from Platinum: at once on this replica, within
 * {@link HEAD_CHECK_INTERVAL_MS} on every other one.
 *
 * Every Platinum call goes through drives/volumes.ts, addressed by the
 * volume's id in its own region. The volume is `unfenced`: no drive row holds
 * it, so the drive write fence does not apply.
 */
import type { ConfigChangeFile } from '@kortix/api-contract';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  DriveStorageError,
  cancelVolumeUpload,
  commitVolumeUpload,
  deleteDriveVolume,
  getDriveVolume,
  listVolumeCommits,
  listVolumeFilesPage,
  openDriveVolume,
  parseVolumeWriteCommit,
  planVolumeUpload,
  putVolumeUploadBlock,
  readVolumeFile,
  removeVolumeFile,
  restoreVolume,
  type DriveVolume,
  type VolumeAttribution,
  type VolumeType,
  type VolumeWriteCommit,
} from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { resolveSessionSandboxRegion } from '../../platform/services/sandbox-region';
import { projectsView } from '../../workspaces/rows';
import { db } from '../../shared/db';
import { ConfigPathInvalidError, type ConfigWrite, type ConfigWriteResult } from '../config-source';
import { RepoFileNotFoundError } from '../git/files';
import type { ProjectFileEntry } from '../git/types';
import { normalizeTreePath } from '../git/mirror';
import { configAttribution, queryAttribution } from './attribution';
import { findConfigVolumeRow, insertConfigVolumeRow, moveConfigVolumeHead, type ConfigVolumeRow } from './rows';

export { configAttribution } from './attribution';

/**
 * What a new config volume is created with. A block volume: every save is a
 * commit, so each one is a version. The never-expire retention setting goes
 * here when Platinum serves it (plan task P2.2); until then the volume keeps
 * Platinum's default history (the newest 50 commits and every commit of the
 * last 7 days, thinned after an hour).
 */
const CONFIG_VOLUME_CREATE: { type: VolumeType } = { type: 'block' };

/** How long a replica serves the Postgres head before it compares it with Platinum's. */
export const HEAD_CHECK_INTERVAL_MS = 60_000;

/** Block PUTs in flight per save, as `writeVolumeFiles`. */
const BLOCK_CONCURRENCY = 8;
const BLOCK_BYTES = 1024 * 1024;

/** Waits before each retry of a read Platinum answered `409 index_pending` (the commit's file index is still being built). */
const INDEX_PENDING_WAITS_MS = [250, 500, 1_000, 2_000, 4_000];

/** How long a save whose commit Platinum queued behind another write waits for its merge. */
const QUEUED_MERGE_WAIT_MS = 20_000;
const QUEUED_MERGE_POLL_MS = 500;

/** One workspace's config volume, as every call here takes it. */
export interface ConfigVolume {
  /** Null: a volume outside any workspace (an operator's, a test's); nothing is recorded in Postgres. */
  projectId: string | null;
  /** Addressed by Platinum's volume id, in its region. */
  volume: DriveVolume;
  /** The version the API serves; null before the volume has one. Moves with every save and restore made through this object. */
  head: string | null;
}

/** One version of the config, newest first in a listing. */
export interface ConfigVolumeVersion {
  id: string;
  /** ISO 8601. */
  created_at: string;
  /** Who it was for, as the save named it; null when it named none (or Platinum does not store it yet). */
  author: { kind: string; id: string; label: string } | null;
  message: string | null;
}

/** `kc-` plus the project id's 32 hex digits. */
export function configVolumeName(projectId: string): string {
  return `kc-${projectId.replace(/-/g, '').toLowerCase()}`;
}

const volumeOf = (row: Pick<ConfigVolumeRow, 'volumeId' | 'region'>): DriveVolume => ({ name: row.volumeId, region: row.region, unfenced: true });

/** Open (create when missing) a block volume by name in `region`. */
async function openBlockVolume(name: string, region: string | null): Promise<{ volume: DriveVolume; head: string | null }> {
  const info = await openDriveVolume({ name, region, unfenced: true }, AbortSignal.timeout(30_000), { create: CONFIG_VOLUME_CREATE });
  if (info.type === 'sharedfs') {
    // A shared volume has no commits: no version could be read back.
    throw new DriveStorageError(409, `Volume ${name} is a shared volume, not a block volume`, 'config_volume_not_block');
  }
  return { volume: { name: info.id, region, unfenced: true }, head: info.head_commit_id ?? null };
}

/**
 * A config volume by name, with no workspace row. For an operator or a live
 * check: nothing is recorded in Postgres.
 */
export async function openConfigVolume(name: string, region: string | null = null): Promise<ConfigVolume> {
  const { volume, head } = await openBlockVolume(name, region);
  return { projectId: null, volume, head };
}

/** The workspace's config volume, or null when it has none yet. Reads Postgres only. */
export async function findConfigVolume(projectId: string): Promise<ConfigVolume | null> {
  const row = await findConfigVolumeRow(projectId);
  return row ? { projectId, volume: volumeOf(row), head: row.headVersionId } : null;
}

/**
 * The workspace's config volume, created with its row on first use. Two
 * requests that race both open the same volume (Platinum opens by name, so
 * a retry never makes a second one); the row insert lets one win and the
 * other reads it. The volume lives in the region of the workspace's sessions.
 */
export async function ensureConfigVolume(projectId: string): Promise<ConfigVolume> {
  const existing = await findConfigVolume(projectId);
  if (existing) return existing;
  const [project] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!project) throw new Error(`project ${projectId} not found`);
  const region = resolveSessionSandboxRegion(project.metadata ?? null) ?? null;
  const { volume, head } = await openBlockVolume(configVolumeName(projectId), region);
  let created: ConfigVolumeRow | null;
  try {
    created = await insertConfigVolumeRow({ projectId, volumeId: volume.name, headVersionId: head, region });
  } catch (err) {
    // The project went away between the read and the insert: no row will
    // ever name the volume, so it goes now. A raced insert never throws.
    await deleteDriveVolume(volume).catch((cause: unknown) => {
      logger.warn(`[config-volume] removing the volume of a vanished project failed: ${volume.name}`, { error: String(cause) });
    });
    throw err;
  }
  if (created) return { projectId, volume, head };
  const raced = await findConfigVolume(projectId);
  if (!raced) throw new Error(`config volume row of project ${projectId} vanished after a conflicting insert`);
  return raced;
}

// replica-local: when this replica last compared each project's Postgres head
// with Platinum's. A missing or old entry costs one Platinum read; it never
// serves a wrong head for longer than HEAD_CHECK_INTERVAL_MS.
const headCheckedAt = new Map<string, number>();
const HEAD_CHECKS_MAX = 10_000;

/** Platinum's head of the volume; null when it has none. */
async function platinumHead(volume: DriveVolume): Promise<string | null> {
  return (await getDriveVolume(volume, AbortSignal.timeout(15_000))).head_commit_id ?? null;
}

/**
 * The version the API serves for the workspace: the Postgres head, compared
 * with Platinum's at most once per {@link HEAD_CHECK_INTERVAL_MS} per replica.
 * When Platinum's head differs (a save landed but its Postgres update
 * failed), Postgres is moved to it. A Platinum that cannot be read serves
 * the Postgres head. Null when the workspace has no config volume or no version.
 */
export async function readConfigHead(projectId: string, now = Date.now()): Promise<string | null> {
  const row = await findConfigVolumeRow(projectId);
  if (!row) return null;
  if (now - (headCheckedAt.get(projectId) ?? -Infinity) < HEAD_CHECK_INTERVAL_MS) return row.headVersionId;
  let live: string | null;
  try {
    live = await platinumHead(volumeOf(row));
  } catch (err) {
    logger.warn(`[config-volume] reading the Platinum head of project ${projectId} failed; serving the Postgres head`, { error: String(err) });
    return row.headVersionId;
  }
  if (headCheckedAt.size >= HEAD_CHECKS_MAX) headCheckedAt.clear();
  headCheckedAt.set(projectId, now);
  if (!live || live === row.headVersionId) return row.headVersionId;
  logger.info(`[config-volume] project ${projectId}: Postgres head ${row.headVersionId} → Platinum head ${live}`);
  await moveConfigVolumeHead(projectId, row.headVersionId, live).catch((err: unknown) => {
    headCheckedAt.delete(projectId);
    logger.warn(`[config-volume] recording the head of project ${projectId} failed`, { error: String(err) });
  });
  return live;
}

/** The volume path of a config path (`agents/a.md` → `/agents/a.md`); throws {@link ConfigPathInvalidError}. */
function volumePath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null) throw new ConfigPathInvalidError(path);
  return `/${normalized}`;
}

/** Run a read, again while Platinum answers `409 index_pending` (right after a commit). */
async function whileIndexPending<T>(read: () => Promise<T>): Promise<T> {
  for (const wait of INDEX_PENDING_WAITS_MS) {
    try {
      return await read();
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.code === 'index_pending')) throw err;
      await Bun.sleep(wait);
    }
  }
  return read();
}

/** One file's text at `at` (default: the head). Throws `RepoFileNotFoundError` when it does not exist there. */
export async function readConfigFile(cv: ConfigVolume, path: string, opts: { at?: string } = {}): Promise<string> {
  const at = opts.at ?? cv.head ?? undefined;
  const target = volumePath(path);
  try {
    return await whileIndexPending(async () => (await readVolumeFile(cv.volume, target, undefined, at)).text());
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') {
      throw new RepoFileNotFoundError(path, at ?? 'head', err);
    }
    throw err;
  }
}

/**
 * Every file at `at` (default: the head), as config-relative paths. `prefix`
 * names a folder: `agents` and `agents/` list everything under it; a partial
 * name matches nothing. Empty when nothing is there.
 */
export async function readConfigTree(cv: ConfigVolume, opts: { at?: string; prefix?: string } = {}): Promise<ProjectFileEntry[]> {
  const at = opts.at ?? cv.head ?? undefined;
  const prefix = opts.prefix?.replace(/\/+$/, '');
  const root = prefix ? volumePath(prefix) : '/';
  const files: ProjectFileEntry[] = [];
  let cursor: string | undefined;
  try {
    do {
      const page = await whileIndexPending(() =>
        listVolumeFilesPage(cv.volume, root, { recursive: true, cursor, at, signal: AbortSignal.timeout(60_000) }),
      );
      for (const e of page.entries) if (e.type === 'file') files.push({ path: e.path.replace(/^\/+/, ''), type: 'file', size: Number(e.size) });
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return [];
    throw err;
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** Versions, newest first: `limit` of them, older than `before` when given. */
export async function listConfigVersions(cv: ConfigVolume, opts: { limit?: number; before?: string } = {}): Promise<ConfigVolumeVersion[]> {
  const commits = await listVolumeCommits(cv.volume, opts.limit ?? 50, opts.before ? { before: opts.before } : {});
  return commits.map((c) => ({
    id: c.id,
    created_at: c.created_at,
    author: c.on_behalf_of ?? null,
    message: c.message ?? null,
  }));
}

/**
 * Record a head this object learned from Platinum. Moves Postgres from the
 * head the write started from; when another write moved it first, Platinum's
 * head decides. A failed update leaves the save landed: it is logged, and the
 * next {@link readConfigHead} on this replica compares with Platinum.
 */
async function recordHead(cv: ConfigVolume, from: string | null, to: string): Promise<void> {
  cv.head = to;
  if (!cv.projectId) return;
  const projectId = cv.projectId;
  try {
    if (await moveConfigVolumeHead(projectId, from, to)) return;
    const [row, live] = await Promise.all([findConfigVolumeRow(projectId), platinumHead(cv.volume)]);
    if (row && live && row.headVersionId !== live) await moveConfigVolumeHead(projectId, row.headVersionId, live);
    if (live) cv.head = live;
  } catch (err) {
    headCheckedAt.delete(projectId);
    logger.warn(`[config-volume] a save landed on ${cv.volume.name} (head ${to}) but recording it for project ${projectId} failed`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The commit the head moves to after a write: the merge commit for `merged`, the head left alone for `noop`. */
async function headAfter(cv: ConfigVolume, commit: VolumeWriteCommit | undefined, before: string | null): Promise<string | null> {
  if (!commit) return platinumHead(cv.volume);
  if (commit.outcome === 'fast') return commit.commit_id;
  if (commit.outcome === 'merged' || commit.outcome === 'noop') return commit.head_commit_id ?? commit.commit_id;
  // `queued`: another write moved the head while this one was built; a merge
  // commit brings it onto the head shortly.
  const deadline = Date.now() + QUEUED_MERGE_WAIT_MS;
  while (Date.now() < deadline) {
    const recent = await listVolumeCommits(cv.volume, 20);
    const landed = recent.find((c) => c.id === commit.commit_id || c.merged_from?.includes(commit.commit_id));
    if (landed) return platinumHead(cv.volume);
    await Bun.sleep(QUEUED_MERGE_POLL_MS);
  }
  throw new DriveStorageError(503, `The config save ${commit.commit_id} is queued behind another write and has not landed yet (head was ${before})`, 'config_save_queued');
}

interface PlannedFile {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  blocks: string[];
}

function planFiles(files: ConfigChangeFile[], blocks: Map<string, Uint8Array<ArrayBuffer>>): PlannedFile[] {
  return files.map((f) => {
    const bytes = new TextEncoder().encode(f.content) as Uint8Array<ArrayBuffer>;
    const shas: string[] = [];
    for (let off = 0; off < bytes.byteLength; off += BLOCK_BYTES) {
      const block = bytes.subarray(off, Math.min(bytes.byteLength, off + BLOCK_BYTES));
      const sha = createHash('sha256').update(block).digest('hex');
      blocks.set(sha, block);
      shas.push(sha);
    }
    return { path: volumePath(f.path), bytes, size: bytes.byteLength, blocks: shas };
  });
}

/** A commit call whose outcome the client cannot know: a 503, or the `404` its retry answers after a 503. */
function isUnknownOutcome(err: unknown): boolean {
  return err instanceof DriveStorageError && (err.status === 503 || (err.status === 404 && err.code !== 'volume_not_found'));
}

/** True when every file holds exactly these bytes at `at`. */
async function holdsFiles(cv: ConfigVolume, files: PlannedFile[], at: string): Promise<boolean> {
  for (const f of files) {
    let got: Uint8Array;
    try {
      got = new Uint8Array(await whileIndexPending(async () => (await readVolumeFile(cv.volume, f.path, undefined, at)).arrayBuffer()));
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) return false;
      throw err;
    }
    if (Buffer.compare(Buffer.from(got), Buffer.from(f.bytes)) !== 0) return false;
  }
  return true;
}

/** One upload: plan, the blocks storage lacks, commit. Cancels the upload when a block fails. */
async function uploadOnce(
  cv: ConfigVolume,
  files: PlannedFile[],
  blocks: Map<string, Uint8Array<ArrayBuffer>>,
  said: VolumeAttribution,
): Promise<VolumeWriteCommit | undefined> {
  // `on_behalf_of` and `message` ride in the plan, as Platinum PR #3899
  // defines; a Platinum without the feature ignores both (measured on
  // production 2026-12-02). No `base`: Platinum's upload routes take none yet
  // (plan task P2.3), and a field it ignores would promise a check it does not make.
  const plan = (await planVolumeUpload(cv.volume, {
    files: files.map((f) => ({ path: f.path, size: f.size, blocks: f.blocks })),
    overwrite: true,
    ...said,
  })) as { upload_id: string; missing?: string[] };
  try {
    const missing = [...new Set(plan.missing ?? [])];
    for (let i = 0; i < missing.length; i += BLOCK_CONCURRENCY) {
      await Promise.all(missing.slice(i, i + BLOCK_CONCURRENCY).map((sha) => putVolumeUploadBlock(cv.volume, plan.upload_id, sha, blocks.get(sha)!)));
    }
  } catch (err) {
    // An open upload holds one of the org's few upload slots until it lapses.
    await cancelVolumeUpload(cv.volume, plan.upload_id).catch(() => undefined);
    throw err;
  }
  return parseVolumeWriteCommit(await commitVolumeUpload(cv.volume, plan.upload_id));
}

/**
 * Write the files as one commit; answers the head after it. A commit whose
 * outcome is unknown (a `503`, or the `404 upload not found` its retry
 * answers) is settled by reading the head: when it moved and holds every
 * file, the save landed; otherwise the upload runs once more (a save that
 * did land makes it a `noop`).
 */
async function writeFiles(cv: ConfigVolume, files: ConfigChangeFile[], said: VolumeAttribution, before: string | null): Promise<string | null> {
  const blocks = new Map<string, Uint8Array<ArrayBuffer>>();
  const planned = planFiles(files, blocks);
  for (let attempt = 0; ; attempt++) {
    try {
      return await headAfter(cv, await uploadOnce(cv, planned, blocks, said), before);
    } catch (err) {
      if (!isUnknownOutcome(err) || attempt > 0) throw err;
      const head = await platinumHead(cv.volume);
      if (head && head !== before && (await holdsFiles(cv, planned, head))) {
        logger.info(`[config-volume] a save on ${cv.volume.name} whose commit answered ${(err as DriveStorageError).status} landed as ${head}`);
        return head;
      }
      logger.warn(`[config-volume] a save on ${cv.volume.name} whose commit answered ${(err as DriveStorageError).status} did not land; sending it again`);
    }
  }
}

/** Remove one file. A file already gone is removed; a `503` is sent once more (a removal that landed answers 404 then). */
async function removeFile(cv: ConfigVolume, path: string, said: VolumeAttribution): Promise<VolumeWriteCommit | undefined | 'gone'> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await removeVolumeFile(cv.volume, path, false, queryAttribution(said));
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return 'gone';
      if (!(err instanceof DriveStorageError && err.status === 503) || attempt > 0) throw err;
    }
  }
}

/**
 * Save `files` and `removes` with `author` and `message`; answers `applied`
 * with the new head version.
 *
 * - The files land as ONE commit (Platinum's block upload). Each removal is a
 *   commit of its own after it: Platinum has no call that writes and removes
 *   in one commit yet. The Postgres head moves once, after the last one, so
 *   the head the API serves never shows half a change; Platinum's history
 *   does.
 * - `base`: Platinum's write routes take no base version until plan task
 *   P2.3 is on Platinum production; until then a save merges onto the head.
 *   Here a `base` that is not Platinum's head when the save starts answers
 *   `head_moved` and saves nothing. Two saves from one base that start
 *   together can still both land (measured on 2026-12-02). P2.3 closes that.
 * - Throws `ConfigPathInvalidError` before any write for a path that names no file.
 */
export async function saveConfigVersion(cv: ConfigVolume, write: ConfigWrite): Promise<ConfigWriteResult> {
  const removes = write.removes.map((path) => volumePath(path));
  for (const f of write.files) volumePath(f.path);
  if (!write.files.length && !removes.length) throw new Error('A config save names at least one file to write or remove');
  const said = configAttribution(write.author, write.message);
  const before = await platinumHead(cv.volume);
  if (write.base !== undefined && write.base !== before) return { status: 'head_moved' };
  let head = before;
  if (write.files.length) head = await writeFiles(cv, write.files, said, before);
  for (const path of removes) {
    const removed = await removeFile(cv, path, said);
    if (removed !== 'gone') head = await headAfter(cv, removed, head);
  }
  if (!head) throw new DriveStorageError(503, `The config save on ${cv.volume.name} left the volume with no head`, 'config_save_no_head');
  // `cv.head` is what this object served; Postgres moves from that.
  if (head !== cv.head) await recordHead(cv, cv.head, head);
  return {
    status: 'applied',
    version: { id: cv.head ?? head, author: write.author, message: write.message, created_at: new Date().toISOString() },
  };
}

/**
 * Restore the whole config to version `to`: a new version whose files are
 * those of `to`, with `author` and `message`. Answers the new head.
 */
export async function restoreConfigVersion(
  cv: ConfigVolume,
  to: string,
  author: ConfigWrite['author'],
  message: string,
): Promise<string> {
  const commit = await restoreVolume(cv.volume, to, configAttribution(author, message));
  await recordHead(cv, cv.head, commit.id);
  return cv.head ?? commit.id;
}
