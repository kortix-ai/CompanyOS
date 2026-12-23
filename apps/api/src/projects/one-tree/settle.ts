/**
 * The last step of a switch to one tree: what somebody wrote or deleted in
 * `/Project` after the switch read it goes to the new place. A box lets go of
 * `/Project` only after the flag is on, so this runs once right behind the
 * flag and once more when the boxes let go; after a stop, the job runs it.
 *
 * Where both places changed, the new place wins and the backup keeps the
 * other copy. A file deleted in `/Project` is deleted at the new place only
 * while that is still the copy the switch made.
 */
import { memoryFolder, MOVE_AUTHOR, MOVE_MESSAGE } from './names';
import { type DriveRow, findProjectDrive } from '../../drives/service';
import { PROJECT_FOLDER_DIR } from '../../drives/project-folder';
import { withConfigGrantLock } from '../../iam/path-access';
import { logger } from '../../lib/logger';
import { isExportablePath } from '../config-git-export/writer';
import { isConfigPath } from '../config-source/config-paths';
import { CONFIG_FILE_MAX_BYTES, type ConfigFileBytes, type ConfigVolume, configTreePages, findConfigVolume, readConfigFileBytes, reconcileConfigHead, saveConfigVersionBytes } from '../config-volume';
import { recordVersionPaths } from '../config-volume/paths';
import { loadProjectRow } from '../lib/project-access';
import type { ProjectRow } from '../lib/serializers';
import { type FolderFile, type FolderListing, listProjectFolder, readFolderFile, removeFolderFiles, stillThere, writeFolderFiles } from '../repo-sync/folder-side';
import { blobOid } from '../repo-sync/plan';
import { accessChanges, planAccess } from './access';
import { accessInput, readAccessAt, rowChanges, writeAccess } from './audiences';
import { renewSwitch, type Switch } from './intent';
import { destinationOf, planMoves } from './paths';

const TRIES = 3;

export const modeOf = (executable: boolean | null): 0o644 | 0o755 => (executable ? 0o755 : 0o644);

/** Every path version `at` of the config volume holds. */
async function pathsAt(cv: ConfigVolume, at: string): Promise<Set<string>> {
  const paths = new Set<string>();
  for await (const page of configTreePages(cv, at)) for (const entry of page) paths.add(entry.path);
  return paths;
}

/** Bring over what changed in `/Project` since `s.files` was recorded, and record it. Throws after {@link TRIES} failures. */
export async function settleLateEdits(s: Switch): Promise<void> {
  const [project, drive, cv] = await Promise.all([loadProjectRow(s.projectId), findProjectDrive(s.projectId), findConfigVolume(s.projectId)]);
  // Archived or gone since: nobody reads the new place.
  if (!project || !drive || !cv) return;
  for (let attempt = 1; ; attempt++) {
    try {
      return await settleOnce(s, project, drive, cv);
    } catch (err) {
      if (attempt === TRIES) throw err;
    }
  }
}

async function settleOnce(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume): Promise<void> {
  await renewSwitch(s);
  const { seen } = s.files;
  const now = await listProjectFolder(drive);
  const late = [...now.files.values()].filter((file) => seen[file.drivePath] !== file.stamp);
  // Asked again one by one: a listing that misses a file deletes nothing.
  const gone: string[] = [];
  for (const path of Object.keys(seen)) if (!now.files.has(path) && !(await stillThere(drive, path))) gone.push(path);
  if (!late.length && !gone.length) return;

  const kept: string[] = [];
  const memory = await settleMemory(s, drive, now, late, gone, kept);
  const config = await settleConfig(s, project, drive, cv, now, late, gone, kept);
  for (const path of gone) delete seen[path];
  for (const file of late) seen[file.drivePath] = file.stamp;
  await renewSwitch(s, s.files);
  logger.info(`[one-tree] project ${s.projectId}: ${memory.written + config.written} late edit(s) and ${memory.removed + config.removed} late delete(s) of ${PROJECT_FOLDER_DIR} brought over; ${kept.length} stay in the backup only`);
}

/** The new places of `gone` that no file of `/Project` claims any more. */
function emptied(store: 'files' | 'config', now: FolderListing, gone: readonly string[]): string[] {
  const placeOf = (path: string) => {
    const to = destinationOf(path);
    return to?.store === store ? to.path : null;
  };
  const claimed = new Set([...now.files.keys()].map(placeOf));
  return [...new Set(gone.flatMap((path) => placeOf(path) ?? []))].filter((path) => !claimed.has(path));
}

async function settleMemory(s: Switch, drive: DriveRow, now: FolderListing, late: readonly FolderFile[], gone: readonly string[], kept: string[]): Promise<{ written: number; removed: number }> {
  const stamps = s.files.memory;
  const moves = late.flatMap((source) => {
    const to = destinationOf(source.drivePath);
    return to?.store === 'files' ? [{ path: to.path, source }] : [];
  });
  const deletes = emptied('files', now, gone);
  if (!moves.length && !deletes.length) return { written: 0, removed: 0 };
  const there = (await listProjectFolder(drive, memoryFolder.to)).files;
  const writes = moves.filter(({ path, source }) => {
    const file = there.get(path);
    if (!file || file.stamp === stamps[path]) return true;
    kept.push(source.drivePath);
    return false;
  });
  const alive = () => renewSwitch(s);
  const copied = await writeFolderFiles(
    drive,
    writes.map(({ path, source }) => ({ drivePath: path, mode: modeOf(source.executable), replaces: there.get(path) ?? null, bytes: () => readFolderFile(drive, source) })),
    alive,
    Infinity,
  );
  for (const { path, source } of writes) if (copied.get(path)?.result !== 'done') kept.push(source.drivePath);
  const removed = await removeFolderFiles(drive, deletes.flatMap((path) => {
    const file = there.get(path);
    return file && file.stamp === stamps[path] ? [file] : [];
  }), alive);
  const after = (await listProjectFolder(drive, memoryFolder.to)).files;
  for (const [path, { result }] of copied) if (result === 'done' && after.has(path)) stamps[path] = after.get(path)!.stamp;
  for (const path of removed.keys()) delete stamps[path];
  const done = (results: Iterable<string>) => [...results].filter((result) => result === 'done').length;
  return { written: done([...copied.values()].map((r) => r.result)), removed: done(removed.values()) };
}

async function settleConfig(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume, now: FolderListing, late: readonly FolderFile[], gone: readonly string[], kept: string[]): Promise<{ written: number; removed: number }> {
  const oids = s.files.added;
  const head = (await reconcileConfigHead(cv))!;
  const held = await pathsAt(cv, head);
  const oidAt = async (path: string) => blobOid(await readConfigFileBytes(cv, path, { at: head }));
  const moves = planMoves(late, [], held, { maxBytes: CONFIG_FILE_MAX_BYTES, isConfig: (path) => isConfigPath(path, { manifestPath: project.manifestPath }), exportable: isExportablePath });
  kept.push(...moves.leftOut.map((f) => f.drivePath));

  const files: Array<ConfigFileBytes & { bytes: Uint8Array<ArrayBuffer> }> = [];
  const added: Array<{ path: string; from: string[] }> = [];
  for (const { path, sources, held: there } of moves.config) {
    const source = sources[0]!;
    const bytes = await readFolderFile(drive, source);
    if (!bytes) continue;
    const current = there ? await oidAt(path) : null;
    // Changed at both places, or two files for one path: the backup keeps them.
    if (sources.length > 1 || (there && current !== oids[path])) {
      if (current !== blobOid(bytes)) kept.push(...sources.map((f) => f.drivePath));
      continue;
    }
    if (!there) added.push({ path, from: [source.drivePath] });
    files.push({ path, bytes, mode: modeOf(source.executable) });
  }
  const removes: string[] = [];
  // Only what the switch put there: a file the volume held before was never `/Project`'s.
  for (const path of emptied('config', now, gone)) if (oids[path] && held.has(path) && (await oidAt(path)) === oids[path]) removes.push(path);
  if (!files.length && !removes.length) return { written: 0, removed: 0 };

  if (added.length) await keepAccess(s, project, drive, cv, head, added, held);
  const saved = await saveConfigVersionBytes(cv, { files, removes, base: head, author: MOVE_AUTHOR, message: MOVE_MESSAGE });
  if (saved.status !== 'applied') throw new Error('the config volume moved');
  await recordVersionPaths(s.projectId, saved.version.id, [...files.map((f) => f.path), ...removes], MOVE_AUTHOR, MOVE_MESSAGE, new Date(saved.version.created_at));
  for (const file of files) oids[file.path] = blobOid(file.bytes);
  for (const path of removes) delete oids[path];
  return { written: files.length, removed: removes.length };
}

/** A new file keeps who reached it, as the files of the switch did. */
async function keepAccess(s: Switch, project: ProjectRow, drive: DriveRow, cv: ConfigVolume, head: string, added: ReadonlyArray<{ path: string; from: string[] }>, held: ReadonlySet<string>): Promise<void> {
  const world = await readAccessAt(project, drive, head, await pathsAt(cv, s.base), true);
  const input = accessInput(world, added, [...held]);
  const access = planAccess(input);
  if (accessChanges(input, access).length) throw new Error('the access of a new file cannot be kept');
  await withConfigGrantLock(project.projectId, () => writeAccess(project, world, rowChanges(world, access)));
}
