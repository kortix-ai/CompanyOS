import { DriveStorageError, listVolumeCommits, readVolumeFile, statVolumeFile, writeVolumeFile, type DriveVolume } from '../drives/volumes';

/** The head commits searched for the commit that carried `base`. A save names a version a few seconds old. */
const LOOKBACK_COMMITS = 30;
/** Writes tried: the base, then the version that re-committed the base's bytes (twice, if a commit lands in between). */
const ATTEMPTS = 3;
/** Commits stat'ed at once while searching for `base`. */
const STAT_BATCH = 10;

/**
 * Write an artifact's entry only while it still holds the bytes of `base`
 * (the version the editor read). Storage's If-Match compares versions, and a
 * version is not a content identity: a session that mounts Files commits a
 * file it pulled, unchanged, as its own write, and the merge makes that
 * commit the file's version (seen live: an API save, then within 1-3 s a
 * merge of the box's side commit with the same bytes and a new version).
 * Every editor save on the old version then answered 409. So a refused write
 * looks for `base` in the recent head commits; when the bytes at head equal
 * the bytes at `base`, it writes again on head's version. Any real change
 * since `base` still refuses (409 `file_changed`).
 */
export async function writeEntryOnBase(volume: DriveVolume, path: string, bytes: Uint8Array<ArrayBuffer>, base: string) {
  let ifMatch = base;
  for (let attempt = 1; ; attempt++) {
    try {
      return await writeVolumeFile(volume, path, bytes, { overwrite: true, ifMatch });
    } catch (err) {
      if (!(err instanceof DriveStorageError && err.code === 'file_changed') || attempt >= ATTEMPTS) throw err;
      const same = await sameBytesAsBase(volume, path, base);
      if (!same || same === ifMatch) throw err;
      ifMatch = same;
    }
  }
}

/** The entry's version at head when its bytes equal those at `base`; null when they differ or `base` is not found. */
async function sameBytesAsBase(volume: DriveVolume, path: string, base: string): Promise<string | null> {
  const commits = (await listVolumeCommits(volume, LOOKBACK_COMMITS)).filter((c) => c.kind !== 'init');
  const head = commits[0];
  if (!head) return null;
  const statAt = (commit: string) => statVolumeFile(volume, path, commit).catch((err) => {
    if (err instanceof DriveStorageError && err.status === 404) return null;
    throw err;
  });
  const now = await statAt(head.id);
  if (!now?.version) return null;
  // Stats go out in batches, newest first: the storage round trip, not the scan, is the cost.
  const older = commits.slice(1);
  for (let i = 0; i < older.length; i += STAT_BATCH) {
    const batch = older.slice(i, i + STAT_BATCH);
    const stats = await Promise.all(batch.map((c) => statAt(c.id)));
    for (const [j, then] of stats.entries()) {
      // The file did not exist yet: `base` is older than this window.
      if (!then) return null;
      if (then.version !== base) continue;
      if (then.size !== now.size) return null;
      const [a, b] = await Promise.all([batch[j]!.id, head.id].map(async (at) => new Uint8Array(await (await readVolumeFile(volume, path, undefined, at)).arrayBuffer())));
      return Buffer.from(a!).equals(Buffer.from(b!)) ? now.version : null;
    }
  }
  return null;
}
