/**
 * A switch to one tree that was taken back (projects/one-tree/undo.ts) left
 * two versions behind: one that added the files of `/Project`, and one that
 * removed them. With the flag off those files are not config, and many of
 * them are the repository's own: the one-way export writes and removes none
 * of them. A file another version wrote too is that version's.
 */
import { volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import type { ConfigVolume } from '../config-volume';
import type { ConfigPathChange } from '../config-volume/paths';
import { MOVE_AUTHOR, MOVE_MESSAGE, MOVE_UNDONE_MESSAGE } from '../one-tree/names';

/** The messages of those versions: their rows of the path index hold no path of the config. */
export const MOVE_MESSAGES: readonly string[] = [MOVE_MESSAGE, MOVE_UNDONE_MESSAGE];

export class UndoneMoves {
  private readonly paths = new Set<string>();

  constructor(private readonly cv: ConfigVolume) {}

  /** Whether `commit` is such a version; its files are left out from here on. */
  async covers(commit: VolumeCommit, record: ConfigPathChange | undefined, signal: AbortSignal): Promise<boolean> {
    const said = record ? { kind: record.author.kind, message: record.message } : { kind: commit.on_behalf_of?.kind, message: commit.message };
    if (said.kind !== MOVE_AUTHOR.kind || !MOVE_MESSAGES.includes(said.message ?? '')) return false;
    for (const path of await volumeCommitChangedPaths(this.cv.volume, commit.id, { signal })) this.paths.add(path);
    return true;
  }

  /** `writes` without the files only those versions wrote. `heldAt`: the paths the other versions name. */
  async without<F extends { path: string }>(writes: F[], heldAt: () => Promise<ReadonlySet<string>>): Promise<F[]> {
    if (!writes.some((file) => this.paths.has(file.path))) return writes;
    const held = await heldAt();
    return writes.filter((file) => !this.paths.has(file.path) || held.has(file.path));
  }
}
