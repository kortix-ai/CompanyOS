/**
 * The switch of a workspace to one tree (flag `config_one_tree`, One Tree
 * Plan P5; feature-flags/write.ts runs it around its own write).
 *
 *   /Project/Memory/<path>           → /Memory/<path>, in Files
 *   every other file of /Project     → the config volume, at its repository path
 *
 * Nothing in `/Project` is changed: it stays in storage as a backup nobody
 * sees. The steps, in order:
 * 1. Refuse. Every reason not to switch is found before the first write
 *    ({@link OneTreeRefusedError}); a dry run answers them all.
 * 2. Copy memory to `/Memory`, and send the other files to the config volume
 *    as one save that nobody sees yet.
 * 3. List `/Project` again. A file that changed meanwhile starts a new round.
 * 4. In one database transaction: the access rows, the volume version, the
 *    flag. When it fails, the version is taken back and the copies go.
 * 5. Settle: a file changed in `/Project` between step 3 and the moment the
 *    boxes let go of it is brought over. Where both places changed, the new
 *    place wins; the backup keeps the other bytes, and the log says how many.
 *
 * Safe to run again after a crash at any point: a file that is at its place
 * already is left there, and a version the switch made without its flag is
 * taken back first. GitHub sync does not run meanwhile (its lease is held).
 *
 * Access (`access.ts`): each audience keeps the level it had on each file.
 */
import { eq } from 'drizzle-orm';
import type { FeatureFlagKey } from '@kortix/api-contract';
import { workspaceFolderOf, PROJECT_FOLDER_DIR, projectFolderMade } from '../../drives/project-folder';
import { FOLDER_MARKER } from '../../drives/folders';
import { FilesReservedNameError, memoryFolderName } from '../../drives/reserved-names';
import { type DriveRow, driveVolume, ensureProjectDrive, findProjectDrive, listFolderGrants, listFolderListRows, readDriveVolume, setFolderGrant, setFolderListRow } from '../../drives/service';
import { listVolumeCommits, listVolumeFiles, removeVolumeFile } from '../../drives/volumes';
import { noteDriveWrite } from '../../drives/conflicts';
import { forgetDriveUsage } from '../../drives/limits';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { generalAccessOn, withConfigGrantLock } from '../../iam/path-access';
import { logger } from '../../lib/logger';
import { db, withDbTransaction } from '../../shared/db';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { metadataMerge, projectsView, updateProjectRows } from '../../workspaces/rows';
import { grantsOfManifestText } from '../agents/grants';
import { CONFIG_EXPORT_MAX_BYTES, CONFIG_EXPORT_TREE_MAX_FILES } from '../config-git-export/export';
import { isExportablePath } from '../config-git-export/writer';
import { configReaderAt } from '../config-source';
import { isConfigPath } from '../config-source/config-paths';
import {
  CONFIG_FILE_MAX_BYTES,
  type ConfigFileBytes,
  type ConfigVolume,
  configTreePages,
  findConfigVolume,
  readConfigFileBytes,
  reconcileConfigHead,
  restoreConfigVersion,
  stageConfigVersionBytes,
} from '../config-volume';
import { CONFIG_IMPORT_SCRIPT } from '../config-volume/import';
import { recordVersionPaths } from '../config-volume/paths';
import { servedConfigWriteRule } from '../lib/config-volume-head';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { type FolderFile, type FolderListing, listProjectFolder, readFolderFile, removeFolderFiles, writeFolderFiles } from '../repo-sync/folder-side';
import { blobOid, repositoryPath } from '../repo-sync/plan';
import { claimSyncLink, findSyncLink, moveFolderRecordsToConfig, renewSyncLease, type SyncLink, writeSyncLink } from '../repo-sync/store';
import { accessChanges, planAccess } from './access';
import { accessInput, type AccessWorld, readAccess, readRows, type RowChange, rowChanges, type StoredAccess, writeAccess } from './audiences';
import { OneTreeRefusedError } from './errors';
import { type LeftOutReason, type MovePlan, planMoves } from './paths';

const AUTHOR = { kind: 'system', id: 'one-tree', label: 'Kortix' } as const;
const MESSAGE = 'Move the project folder onto the config volume';
/** The project metadata key that says `/Memory` was made by a switch that has not finished. */
export const ONE_TREE_METADATA_KEY = 'one_tree';
const ONE_TREE: FeatureFlagKey = 'config_one_tree';
/** Rounds before the switch gives up on files that keep changing. */
const ROUNDS = 3;
/** Access rows one switch writes at most. */
const MAX_ROW_CHANGES = 5_000;
const READ_CONCURRENCY = 16;
const SYNC_WAIT_S = 60;

const memoryTop = workspaceFolderOf({ oneTree: true }).dir;

export interface OneTreeOptions {
  /** Files and bytes of `/Project` one run may move. The operator script passes none. */
  limits?: { files: number; bytes: number };
  /** Switch although files cannot move: they stay in the backup only. */
  acceptLeftOut?: boolean;
}

interface Count {
  files: number;
  bytes: number;
}

/** What a switch did or would do. Paths, never content. */
export interface OneTreeReport {
  project_id: string;
  status: 'would_move' | 'moved' | 'refused';
  /** Every reason the switch refuses; only a dry run answers more than one. */
  refusals: Array<{ code: string; message: string; paths: string[]; count: number }>;
  config: Count;
  memory: Count;
  /** Files of `/Project` that are at their place already, or twice in `/Project` with one content. */
  same: number;
  left_out: Array<{ path: string; reason: LeftOutReason }>;
  collisions: string[];
  access: {
    rows: number;
    /** Shares on a folder with no file in it: the config volume has no empty folder, so they end. */
    empty_shares: string[];
    /** Rows copied to `/Memory`. */
    memory_rows: number;
  };
}

// ─── The plan ───────────────────────────────────────────────────────────────

interface Loaded {
  path: string;
  sources: FolderFile[];
  bytes: Uint8Array<ArrayBuffer>;
  mode: 0o644 | 0o755;
}

interface Plan {
  project: ProjectRow;
  drive: DriveRow | null;
  cv: ConfigVolume;
  head: string;
  folder: FolderListing;
  moves: MovePlan<FolderFile>;
  /** The files the save adds. */
  add: Loaded[];
  /** Files already on the volume with the same bytes. */
  same: number;
  collisions: string[];
  world: AccessWorld;
  rows: RowChange[];
  emptyShares: string[];
  refusals: Array<OneTreeRefusedError | FilesReservedNameError>;
}

const modeOf = (executable: boolean | null): 0o644 | 0o755 => (executable ? 0o755 : 0o644);
const sum = (files: ReadonlyArray<{ size: number }>): Count => ({ files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) });
const refused = (...args: ConstructorParameters<typeof OneTreeRefusedError>) => new OneTreeRefusedError(...args);

/** The project, ready to switch: its config is on the volume, its access rows are stored, its `/Project` was made. Throws what no dry run gets past. */
async function readyProject(projectId: string): Promise<{ project: ProjectRow; cv: ConfigVolume; head: string }> {
  const project = await loadProjectRow(projectId);
  const cv = project ? await findConfigVolume(projectId) : null;
  const head = cv ? await reconcileConfigHead(cv) : null;
  if (!project || !cv || !head) throw refused('one_tree_not_ready', 'The config volume of this workspace holds no version yet. Import the config first. Nothing was changed.');
  if (!resolveFeatureFlag(project.metadata, 'path_access') || !generalAccessOn(project.metadata)) {
    throw refused('one_tree_not_ready', 'Drive-style access (path_access) has to be on, with its general access stored, before one tree. Nothing was changed.');
  }
  if (project.repoUrl && !projectFolderMade(project.metadata)) {
    throw refused(
      'one_tree_project_folder_missing',
      `The files of the repository that are not config were never copied to ${PROJECT_FOLDER_DIR}, so the switch would leave them behind. Run the project folder import first. Nothing was changed.`,
    );
  }
  return { project, cv, head };
}

/** Everything the switch would do, and every reason not to. Writes nothing; `apply` makes the agents' service accounts. */
async function plan(projectId: string, opts: OneTreeOptions, apply: boolean, resuming: boolean): Promise<Plan> {
  const { project, cv, head } = await readyProject(projectId);
  const refusals: Plan['refusals'] = [];
  const drive = await findProjectDrive(projectId);
  const taken = resuming ? [] : await memoryNames(drive);
  if (taken.length) refusals.push(new FilesReservedNameError(taken, memoryNameMessage(taken)));

  const folder = await listProjectFolder(drive);
  const size = sum([...folder.files.values()]);
  if (opts.limits && (size.files > opts.limits.files || size.bytes > opts.limits.bytes)) {
    const error = refused(
      'one_tree_use_script',
      `${PROJECT_FOLDER_DIR} holds ${size.files} files (${size.bytes} bytes), more than one request moves. Run apps/api/${CONFIG_IMPORT_SCRIPT} with --one-tree.`,
      { limits: opts.limits, script: `apps/api/${CONFIG_IMPORT_SCRIPT} --one-tree` },
    );
    // The rest of the plan reads every file: not in a request.
    throw error;
  }

  const held = new Map<string, { executable: boolean | null; size: number }>();
  for await (const page of configTreePages(cv, head)) for (const entry of page) held.set(entry.path, { executable: entry.mode === undefined ? null : (entry.mode & 0o111) !== 0, size: Number(entry.size ?? 0) });
  const rules = (await servedConfigWriteRule(project))?.rules ?? { manifestPath: project.manifestPath };
  const moves = planMoves(folder.files.values(), folder.links, new Set(held.keys()), { maxBytes: CONFIG_FILE_MAX_BYTES, isConfig: (path) => isConfigPath(path, rules), exportable: isExportablePath });

  const { add, same, collisions } = await compare(moves, drive, cv, head, (path) => held.get(path)?.executable ?? null);
  const clashes = [...new Set([...collisions, ...moves.clashes])].sort();
  if (clashes.length) refusals.push(refused('one_tree_path_collision', 'Two different files claim one path of the repository. Rename or remove one of each, then switch again. Nothing was changed.', { paths: clashes }));
  if (moves.leftOut.length && !opts.acceptLeftOut) {
    const reasons: Record<string, number> = {};
    for (const { reason } of moves.leftOut) reasons[reason] = (reasons[reason] ?? 0) + 1;
    refusals.push(refused('one_tree_files_left_out', `The config volume cannot hold ${moves.leftOut.length} file(s) of ${PROJECT_FOLDER_DIR}. Move or remove them, or accept that only the backup keeps them. Nothing was changed.`, { paths: moves.leftOut.map((f) => f.drivePath), reasons }));
  }
  const after = { files: held.size + add.length, bytes: [...held.values()].reduce((n, f) => n + f.size, 0) + add.reduce((n, f) => n + f.bytes.byteLength, 0) };
  if (after.files > CONFIG_EXPORT_TREE_MAX_FILES || after.bytes > CONFIG_EXPORT_MAX_BYTES) {
    refusals.push(refused('one_tree_too_large', `The whole tree would hold ${after.files} files (${after.bytes} bytes), more than one version may. Nothing was changed.`, { limits: { files: CONFIG_EXPORT_TREE_MAX_FILES, bytes: CONFIG_EXPORT_MAX_BYTES } }));
  }

  const found = await (await configReaderAt(project, head, { gitAuth: 'none' })).readManifestFile({ strictRef: true });
  const top = [...new Set([...held.keys()].map((path) => path.split('/')[0]!))];
  const world = await readAccess(project, drive, grantsOfManifestText(found?.content ?? null), top, apply);
  const input = accessInput(world, add.map((f) => ({ path: f.path, from: f.sources.map((s) => s.drivePath) })), [...held.keys()]);
  const access = planAccess(input);
  const changes = accessChanges(input, access);
  const rows = rowChanges(world, access);
  if (changes.length || world.narrowed || rows.length > MAX_ROW_CHANGES) {
    const why = world.narrowed
      ? `${world.narrowed} member(s) may do less in ${PROJECT_FOLDER_DIR} than their role says, which shares cannot express.`
      : changes.length
        ? 'Files whose level is another file’s cannot keep who reaches them.'
        : `It would take ${rows.length} access rows, more than ${MAX_ROW_CHANGES}.`;
    refusals.push(refused('one_tree_access_changes', `The switch cannot keep everybody’s access as it is. ${why} Nothing was changed.`, { paths: [...new Set(changes.map((c) => c.path))].sort() }));
  }
  return { project, drive, cv, head, folder, moves, add, same, collisions: clashes, world, rows, emptyShares: [...new Set(access.empty.map((s) => s.path))].sort(), refusals };
}

/** The names a person could take for `/Memory`, on the volume or in a share. */
async function memoryNames(drive: DriveRow | null): Promise<string[]> {
  if (!drive) return [];
  // With a signal the listing is read now: a kept one could miss a folder made a moment ago.
  const now = AbortSignal.timeout(60_000);
  const [entries, grants, lists] = await Promise.all([readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false, now), () => []), listFolderGrants(drive, { people: true }), listFolderListRows(drive)]);
  return [...new Set([...entries, ...grants, ...lists].flatMap(({ path }) => memoryFolderName(path) ?? []))].sort();
}

const memoryNameMessage = (folders: readonly string[]) =>
  `Files holds ${folders.join(', ')} at its top level. With one tree, ${memoryTop} is the workspace's memory, and names that look like it are taken. Rename or move those folders first, then switch again. Nothing was changed.`;

/** Read every file that goes to the volume, and compare the ones that claim one path. */
async function compare(moves: MovePlan<FolderFile>, drive: DriveRow | null, cv: ConfigVolume, head: string, heldMode: (path: string) => boolean | null): Promise<{ add: Loaded[]; same: number; collisions: string[] }> {
  const add: Loaded[] = [];
  const collisions: string[] = [];
  let same = 0;
  await mapWithConcurrency(moves.config, READ_CONCURRENCY, async ({ path, sources, held }) => {
    const copies = await Promise.all(sources.map(async (source) => ({ bytes: await readFolderFile(drive!, source), executable: source.executable })));
    // Gone since the listing: the next listing says so, and the round starts again.
    if (copies.some((copy) => !copy.bytes)) return;
    if (held) copies.push({ bytes: new Uint8Array(await readConfigFileBytes(cv, path, { at: head })), executable: heldMode(path) });
    const [one] = copies as Array<{ bytes: Uint8Array<ArrayBuffer>; executable: boolean | null }>;
    const equal = copies.every((copy) => Buffer.compare(copy.bytes!, one!.bytes) === 0 && (copy.executable === null || one!.executable === null || copy.executable === one!.executable));
    if (!equal) collisions.push(path);
    else if (held) same += sources.length;
    else {
      same += sources.length - 1;
      add.push({ path, sources, bytes: one!.bytes, mode: modeOf(one!.executable) });
    }
  });
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
  return { add: add.sort(byPath), same, collisions };
}

function reportOf(p: Plan, status: OneTreeReport['status']): OneTreeReport {
  return {
    project_id: p.project.projectId,
    status,
    refusals: p.refusals.map((r) => {
      const paths = r instanceof FilesReservedNameError ? r.folders : (r.detail.paths ?? []);
      return { code: r.code, message: r.message, paths, count: r instanceof FilesReservedNameError ? paths.length : (r.detail.count ?? 0) };
    }),
    config: { files: p.add.length, bytes: p.add.reduce((n, f) => n + f.bytes.byteLength, 0) },
    memory: sum(p.moves.memory.map((f) => f.source)),
    same: p.same,
    left_out: p.moves.leftOut.map((f) => ({ path: f.drivePath, reason: f.reason })),
    collisions: p.collisions,
    access: { rows: p.rows.length, empty_shares: p.emptyShares, memory_rows: p.world.memory.length },
  };
}

/** What the switch would do: every file, collision and refusal, and nothing written. */
export async function dryRunOneTree(projectId: string, opts: OneTreeOptions = {}): Promise<OneTreeReport> {
  const p = await plan(projectId, opts, false, false);
  return reportOf(p, p.refusals.length ? 'refused' : 'would_move');
}

// ─── The switch ─────────────────────────────────────────────────────────────

export interface OneTreeSwitch<T> {
  written: T;
  report: OneTreeReport;
  /** Bring over what changed in `/Project` since it was read. Never throws. Call it again once no box mounts `/Project`. */
  settle(): Promise<void>;
}

/** Another writer came first: read everything again. */
class MovedError extends Error {}

/** Switch `projectId`; `write` stores the flag and runs inside the last transaction. */
export async function switchToOneTree<T>(projectId: string, write: () => Promise<T>, opts: OneTreeOptions = {}): Promise<OneTreeSwitch<T>> {
  const lease = await holdRepoSync(projectId);
  try {
    await takeBackUnfinished(projectId);
    for (let round = 1; ; round++) {
      try {
        return await switchOnce(projectId, write, opts, lease);
      } catch (err) {
        if (!(err instanceof MovedError)) throw err;
        if (round === ROUNDS) throw refused('one_tree_files_moving', `The files of this workspace kept changing during ${ROUNDS} tries. Try again when it is quieter. Nothing was changed.`);
      }
    }
  } finally {
    // The next sync pass runs at once and compares both sides again.
    if (lease) await writeSyncLink(lease, { pending: true, retryInMs: null }, { done: true });
  }
}

async function switchOnce<T>(projectId: string, write: () => Promise<T>, opts: OneTreeOptions, lease: SyncLink | null): Promise<OneTreeSwitch<T>> {
  const alive = async () => {
    if (lease) await renewSyncLease(lease);
  };
  const started = unfinished((await loadProjectRow(projectId))?.metadata);
  const p = await plan(projectId, opts, true, started);
  if (p.refusals.length) throw p.refusals[0]!;
  await alive();
  const { project, cv } = p;
  const drive = p.drive ?? (await ensureProjectDrive(project.accountId, projectId));
  const memory = await copyMemory(project, drive, p, alive);
  let landed = false;
  try {
    const files: ConfigFileBytes[] = p.add.map(({ path, bytes, mode }) => ({ path, bytes, mode }));
    await alive();
    const staged = files.length ? await stageConfigVersionBytes(cv, { files, base: p.head, author: AUTHOR, message: MESSAGE }) : null;
    try {
      if (!sameListing(p.folder, await listProjectFolder(drive))) throw new MovedError();
      await alive();
      const written = await withDbTransaction(async () => {
        // Not `for update`: a config save that records its paths takes a key lock on the row, and must not wait for this.
        const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).for('no key update');
        // The flags the plan was made for, and no other switch in between.
        if (!row || resolveFeatureFlag(row.metadata, ONE_TREE) || !resolveFeatureFlag(row.metadata, 'path_access')) throw new MovedError();
        await withConfigGrantLock(projectId, async () => {
          if (rowsKey(await readRows(projectId, p.drive)) !== rowsKey(p.world)) throw new MovedError();
          await writeAccess(project, p.world, p.rows);
        });
        await copyMemoryAccess(drive, p.world);
        if (staged) {
          const saved = await staged.commit();
          if (saved.status !== 'applied') throw new MovedError();
          landed = true;
          await recordVersionPaths(projectId, saved.version.id, files.map((f) => f.path), AUTHOR, MESSAGE, new Date(saved.version.created_at));
        } else if ((await reconcileConfigHead(cv)) !== p.head) throw new MovedError();
        if (lease) await moveFolderRecordsToConfig(lease.linkId, p.moves.leftOut.flatMap((f) => repositoryPath(f.drivePath) ?? []));
        await updateProjectRows(eq(projectsView.projectId, projectId), { metadata: metadataMerge({ [ONE_TREE_METADATA_KEY]: { moved_at: new Date().toISOString() } }) });
        return write();
      });
      logger.info(`[one-tree] project ${projectId}: ${p.add.length} file(s) moved to the config volume, ${p.moves.memory.length} to ${memoryTop}, ${p.same} there already, ${p.moves.leftOut.length} left out; ${p.rows.length} access row(s) changed`);
      return { written, report: reportOf(p, 'moved'), settle: settler(p, drive, memory.stamps) };
    } catch (err) {
      if (!landed) await staged?.cancel();
      throw err;
    }
  } catch (err) {
    if (landed) await restoreConfigVersion(cv, p.head, AUTHOR, `${MESSAGE}: taken back`);
    await undoMemory(projectId, drive, memory.made, alive);
    throw err;
  }
}

/** The stored rows, as one string. */
const rowsKey = (world: StoredAccess) =>
  [world.rows, world.shares, world.memory].map((rows) => rows.map((r) => `${r.audience} ${r.path} ${r.level}`).sort().join('\n')).join('\n\n');

const sameListing = (a: FolderListing, b: FolderListing) => a.files.size === b.files.size && a.links.length === b.links.length && [...a.files].every(([path, file]) => b.files.get(path)?.stamp === file.stamp);

/** A switch that made `/Memory` and never finished. */
const unfinished = (metadata: unknown): boolean => {
  const marker = (metadata as Record<string, { started_at?: unknown } | undefined> | null)?.[ONE_TREE_METADATA_KEY];
  return typeof marker?.started_at === 'string';
};

/** The version a switch made before it could store the flag: nobody asked for its files yet. */
async function takeBackUnfinished(projectId: string): Promise<void> {
  const project = await loadProjectRow(projectId);
  const cv = project && unfinished(project.metadata) ? await findConfigVolume(projectId) : null;
  if (!cv) return;
  const head = await reconcileConfigHead(cv);
  const [newest] = await listVolumeCommits(cv.volume, 1);
  if (head && newest?.id === head && newest.message === MESSAGE && newest.parent_id) await restoreConfigVersion(cv, newest.parent_id, AUTHOR, `${MESSAGE}: taken back`);
}

/** Hold GitHub sync until the switch is done; null when it is off. */
async function holdRepoSync(projectId: string): Promise<SyncLink | null> {
  for (let second = 0; second < SYNC_WAIT_S; second++) {
    const link = await findSyncLink(projectId);
    if (!link?.enabled) return null;
    const claimed = await claimSyncLink(link.linkId);
    if (claimed) return claimed;
    await Bun.sleep(1_000);
  }
  throw refused('one_tree_sync_busy', 'GitHub sync is working on this workspace. Try again in a few minutes. Nothing was changed.');
}

// ─── Memory ─────────────────────────────────────────────────────────────────

interface MemoryCopy {
  /** The files this run made. */
  made: FolderFile[];
  /** The version of each file of `/Memory` right after the copy. */
  stamps: Map<string, string>;
}

/** Copy `/Project/Memory` to `/Memory`. Never replaces a file with other bytes. */
async function copyMemory(project: ProjectRow, drive: DriveRow, p: Plan, alive: () => Promise<void>): Promise<MemoryCopy> {
  await updateProjectRows(eq(projectsView.projectId, project.projectId), { metadata: metadataMerge({ [ONE_TREE_METADATA_KEY]: { started_at: new Date().toISOString() } }) });
  const there = await listProjectFolder(drive, memoryTop);
  const missing: typeof p.moves.memory = [];
  const other: string[] = [];
  await mapWithConcurrency(p.moves.memory, READ_CONCURRENCY, async (move) => {
    const copy = there.files.get(move.path);
    if (!copy) missing.push(move);
    else {
      const [from, to] = await Promise.all([readFolderFile(drive, move.source), readFolderFile(drive, copy)]);
      if (!from || !to) throw new MovedError();
      if (Buffer.compare(from, to) !== 0) other.push(move.path);
    }
  });
  if (other.length) throw refused('one_tree_path_collision', `${memoryTop} holds other files than ${PROJECT_FOLDER_DIR} from a switch that did not finish. Move them elsewhere, then switch again.`, { paths: other.sort() });
  const inMemory = [...p.folder.folders].filter((folder) => folder.startsWith(`${memorySource}/`) && ![...p.folder.files.keys()].some((file) => file.startsWith(`${folder}/`)));
  // Storage keeps an empty folder by a marker file, and `/Memory` itself is there with no memory yet.
  const markers = [memoryTop, ...inMemory.map((folder) => `${memoryTop}${folder.slice(memorySource.length)}`)].map((folder) => `${folder}/${FOLDER_MARKER}`);
  const copied = await writeFolderFiles(
    drive,
    [
      ...markers.map((drivePath) => ({ drivePath, mode: 0o644, replaces: null, bytes: async () => new Uint8Array(new ArrayBuffer(0)) })),
      ...missing.map((move) => ({ drivePath: move.path, mode: modeOf(move.source.executable), replaces: null, bytes: () => readFolderFile(drive, move.source) })),
    ],
    alive,
    Infinity,
  );
  const after = await listProjectFolder(drive, memoryTop);
  const made = missing.flatMap((move) => after.files.get(move.path) ?? []);
  const failed = missing.filter((move) => copied.get(move.path)?.result !== 'done');
  if (failed.length) {
    await undoMemory(project.projectId, drive, made.filter((file) => copied.get(file.drivePath)?.result === 'done'), alive);
    if (failed.some((move) => copied.get(move.path)?.result === 'full')) throw refused('one_tree_storage_full', `Files has no room for a copy of ${memorySource}. Free up space, then switch again. Nothing was changed.`);
    throw new MovedError();
  }
  noteDriveWrite(drive.driveId);
  forgetDriveUsage(drive.platinumVolumeName);
  return { made, stamps: new Map([...after.files].map(([path, file]) => [path, file.stamp])) };
}

/** Remove the copies of a switch that failed, and `/Memory` with them when nothing else is in it. What stays, the next run goes on from. */
async function undoMemory(projectId: string, drive: DriveRow, made: readonly FolderFile[], alive: () => Promise<void>): Promise<void> {
  try {
    await removeFolderFiles(drive, made, alive);
    if ((await listProjectFolder(drive, memoryTop)).files.size) return;
    await removeVolumeFile(driveVolume(drive), memoryTop, true);
    await updateProjectRows(eq(projectsView.projectId, projectId), { metadata: metadataMerge({}, [ONE_TREE_METADATA_KEY]) });
  } catch (err) {
    logger.warn(`[one-tree] project ${projectId}: removing the copies of a switch that failed stopped; the next switch goes on from them`, { error: err instanceof Error ? err.name : typeof err });
  }
}

const memorySource = workspaceFolderOf({ oneTree: false }).memory;

/** Whoever reached `/Project/Memory` through a share reaches `/Memory` the same way. */
async function copyMemoryAccess(drive: DriveRow, world: AccessWorld): Promise<void> {
  const rank = { list: 0, read: 1, write: 2, manage: 3 };
  const best = new Map<string, AccessWorld['memory'][number]>();
  for (const row of world.memory) {
    const key = `${row.audience} ${row.path} ${row.level === 'list'}`;
    const now = best.get(key);
    if (!now || rank[row.level] > rank[now.level]) best.set(key, row);
  }
  for (const { audience, path, level, source } of best.values()) {
    if (level === 'list') {
      await setFolderListRow(drive, path, { grantedBy: null, source: 'manual' });
      continue;
    }
    const [type, id] = audience.split(':') as ['user' | 'group' | 'agent', string];
    await setFolderGrant({ drive, path, principal: { type, id }, level, grantedBy: null, source: source === 'system' ? 'system' : 'manual' });
  }
}

// ─── Late edits ─────────────────────────────────────────────────────────────

/** Bring over what somebody wrote to `/Project` after the switch read it. */
function settler(p: Plan, drive: DriveRow, memoryStamps: Map<string, string>): () => Promise<void> {
  const { project } = p;
  // What the switch put on the volume, and what it saw in `/Project`.
  const oids = new Map(p.add.map((f) => [f.path, blobOid(f.bytes)]));
  const seen = new Map([...p.folder.files].map(([path, file]) => [path, file.stamp]));
  const once = async () => {
    const now = await listProjectFolder(drive);
    const late = [...now.files.values()].filter((file) => seen.get(file.drivePath) !== file.stamp);
    if (!late.length) return;
    const cv = (await findConfigVolume(project.projectId))!;
    const head = (await reconcileConfigHead(cv))!;
    const held = new Set<string>();
    for await (const page of configTreePages(cv, head)) for (const entry of page) held.add(entry.path);
    const moves = planMoves(late, [], held, { maxBytes: CONFIG_FILE_MAX_BYTES, isConfig: (path) => isConfigPath(path, { manifestPath: project.manifestPath }), exportable: isExportablePath });
    const kept: string[] = moves.leftOut.map((f) => f.drivePath);
    const done: FolderFile[] = [];

    const inMemory = await listProjectFolder(drive, memoryTop);
    const writes = moves.memory.flatMap((move) => {
      const there = inMemory.files.get(move.path) ?? null;
      if (there && there.stamp !== memoryStamps.get(move.path)) kept.push(move.source.drivePath);
      else return [{ move, request: { drivePath: move.path, mode: modeOf(move.source.executable), replaces: there, bytes: () => readFolderFile(drive, move.source) } }];
      return [];
    });
    const copied = await writeFolderFiles(drive, writes.map((w) => w.request), async () => undefined, Infinity);
    for (const { move } of writes) (copied.get(move.path)?.result === 'done' ? done : ((kept.push(move.source.drivePath)), [])).push(move.source);

    const files: ConfigFileBytes[] = [];
    const added: Array<{ path: string; from: string[] }> = [];
    for (const { path, sources, held: there } of moves.config) {
      const source = sources[0]!;
      const bytes = await readFolderFile(drive, source);
      if (!bytes) continue;
      const current = there ? blobOid(await readConfigFileBytes(cv, path, { at: head })) : null;
      // Changed at both places, or two files for one path: the backup keeps them.
      if (sources.length > 1 || (there && current !== oids.get(path))) {
        if (current !== blobOid(bytes)) kept.push(...sources.map((s) => s.drivePath));
        continue;
      }
      if (!there) added.push({ path, from: [source.drivePath] });
      files.push({ path, bytes, mode: modeOf(source.executable) });
      done.push(source);
    }
    if (files.length) {
      // A new file keeps who reached it, as the files of the switch did.
      const world: AccessWorld = { ...p.world, ...(await readRows(project.projectId, drive)) };
      const input = accessInput(world, added, [...held]);
      const access = planAccess(input);
      if (accessChanges(input, access).length) throw new Error('the access of a new file cannot be kept');
      await withConfigGrantLock(project.projectId, () => writeAccess(project, world, rowChanges(world, access)));
      const staged = await stageConfigVersionBytes(cv, { files, base: head, author: AUTHOR, message: MESSAGE });
      const saved = await staged.commit();
      if (saved.status !== 'applied') throw new Error('the config volume moved');
      await recordVersionPaths(project.projectId, saved.version.id, files.map((f) => f.path), AUTHOR, MESSAGE, new Date(saved.version.created_at));
      for (const file of files) oids.set(file.path, blobOid(file.bytes as Uint8Array<ArrayBuffer>));
    }
    for (const file of late) seen.set(file.drivePath, file.stamp);
    for (const [path, file] of (await listProjectFolder(drive, memoryTop)).files) if (copied.has(path)) memoryStamps.set(path, file.stamp);
    logger.info(`[one-tree] project ${project.projectId}: ${done.length} late edit(s) of ${PROJECT_FOLDER_DIR} brought over; ${kept.length} stay in the backup only`, { kept: kept.length });
  };
  return async () => {
    for (let attempt = 1; attempt <= ROUNDS; attempt++) {
      try {
        return await once();
      } catch (err) {
        if (attempt === ROUNDS) logger.error(`[one-tree] project ${project.projectId}: reading late edits of ${PROJECT_FOLDER_DIR} failed; the backup keeps them`, { error: err instanceof Error ? err.name : typeof err });
      }
    }
  };
}
