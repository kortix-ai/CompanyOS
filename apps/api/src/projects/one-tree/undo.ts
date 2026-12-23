/**
 * Take back a switch to one tree that did not store its flag: the files it
 * put on the config volume, and its copies in `/Memory`. Never what anybody
 * else wrote: a file somebody saved over one of the switch's stays, on the
 * volume and in `/Memory`. Safe to run again after a stop at any point.
 */
import { memoryFolder, MOVE_AUTHOR, MOVE_MESSAGE, MOVE_UNDONE_MESSAGE } from './names';
import { findProjectDrive, driveVolume, type DriveRow } from '../../drives/service';
import { listVolumeCommits, removeVolumeFile } from '../../drives/volumes';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { type ConfigVolume, configFileChanges, findConfigVolume, reconcileConfigHead, saveConfigVersionBytes } from '../config-volume';
import { recordVersionPaths } from '../config-volume/paths';
import { type FolderFile, listProjectFolder, readFolderFile, removeFolderFiles } from '../repo-sync/folder-side';
import { endSwitch, releaseSwitch, renewSwitch, type Switch } from './intent';

/** Saves of other people that may land in between before the undo waits for its next run. */
const TRIES = 5;
const WALK_PAGE = 100;
const READ_CONCURRENCY = 16;

/**
 * Undo `s` and take it off the record. Throws when it could not finish; the
 * record stays. `unsure`: storage never said whether the version landed. When
 * it is not there now, the record stays too, and the job looks once more.
 */
export async function undoSwitch(s: Switch, opts: { unsure?: boolean } = {}): Promise<void> {
  await renewSwitch(s);
  const cv = await findConfigVolume(s.projectId);
  const landed = cv ? await takeBackVersion(s, cv) : false;
  const drive = await findProjectDrive(s.projectId);
  if (drive) await takeBackMemory(s, drive);
  await (opts.unsure && !landed ? releaseSwitch(s) : endSwitch(s));
}

/**
 * Remove the files the switch added, in a new version on the head: only the
 * ones that are still as the switch wrote them. The save names its base, so
 * another writer's save in between is read first, never lost. Answers whether
 * the version had landed.
 */
async function takeBackVersion(s: Switch, cv: ConfigVolume): Promise<boolean> {
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    await renewSwitch(s);
    const head = await reconcileConfigHead(cv);
    if (!head || head === s.base) return false;
    const version = await versionOf(s, cv);
    if (!version) return false;
    const since = new Set<string>();
    if (version.id !== head) for await (const { path } of configFileChanges(cv, version.id, head)) since.add(path);
    const added = Object.keys(s.files.added);
    const record = (id: string, paths: string[], message: string, at: string) => recordVersionPaths(s.projectId, id, paths, MOVE_AUTHOR, message, new Date(at), { replaceAttribution: true });
    // Both versions say whose they are: the git export sends neither (config-git-export/undone-moves.ts).
    await record(version.id, added, MOVE_MESSAGE, version.created_at);
    const removes = added.filter((path) => !since.has(path));
    if (!removes.length) return true;
    const saved = await saveConfigVersionBytes(cv, { files: [], removes, base: head, author: MOVE_AUTHOR, message: MOVE_UNDONE_MESSAGE });
    if (saved.status !== 'applied') continue;
    await record(saved.version.id, removes, MOVE_UNDONE_MESSAGE, saved.version.created_at);
    return true;
  }
  throw new Error('the config volume kept moving');
}

/**
 * The version the switch made: the one right after its base, when it adds
 * exactly the files the switch recorded before it sent them. Null: it never
 * landed. Storage may not keep a version's author and message, so they do
 * not decide.
 */
async function versionOf(s: Switch, cv: ConfigVolume): Promise<{ id: string; created_at: string } | null> {
  const added = new Set(Object.keys(s.files.added));
  if (!added.size) return null;
  let before: string | undefined;
  for (;;) {
    const page = await listVolumeCommits(cv.volume, WALK_PAGE, before ? { before } : {});
    const next = page.find((commit) => commit.parent_id === s.base);
    if (next) {
      let same = 0;
      for await (const change of configFileChanges(cv, s.base, next.id)) {
        if (change.from || !added.has(change.path)) return null;
        same++;
      }
      return same === added.size ? next : null;
    }
    if (page.length < WALK_PAGE) return null;
    before = page.at(-1)!.id;
  }
}

/** Remove the copies in `/Memory` that nobody changed, and the folder when nothing else is in it. */
async function takeBackMemory(s: Switch, drive: DriveRow): Promise<void> {
  const [there, source] = await Promise.all([listProjectFolder(drive, memoryFolder.to), listProjectFolder(drive, memoryFolder.from)]);
  if (!there.token) return;
  const copies: FolderFile[] = [];
  await mapWithConcurrency([...there.files.values()], READ_CONCURRENCY, async (file) => {
    if (s.files.memory[file.drivePath] === file.stamp || (await sameAs(drive, file, source.files.get(`${memoryFolder.from}${file.drivePath.slice(memoryFolder.to.length)}`)))) copies.push(file);
  });
  const removed = await removeFolderFiles(drive, copies, () => renewSwitch(s));
  const stuck = [...removed.values()].filter((result) => result === 'busy' || result === 'refused').length;
  if (stuck) throw new Error(`${stuck} file(s) of ${memoryFolder.to} could not be removed`);
  const left = await listProjectFolder(drive, memoryFolder.to);
  if (left.files.size || left.links.length) return;
  await removeVolumeFile(driveVolume(drive), memoryFolder.to, true).catch((err: unknown) => {
    if ((err as { status?: unknown }).status !== 404) throw err;
  });
}

/** The switch stopped before it recorded its copies: a file with the bytes of its source is one. */
async function sameAs(drive: DriveRow, file: FolderFile, source: FolderFile | undefined): Promise<boolean> {
  if (!source || source.size !== file.size) return false;
  const [a, b] = await Promise.all([readFolderFile(drive, file), readFolderFile(drive, source)]);
  return !!a && !!b && Buffer.compare(a, b) === 0;
}
