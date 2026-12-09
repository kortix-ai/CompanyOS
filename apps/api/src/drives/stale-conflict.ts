// A conflict copy that only holds an old version. Storage's drive merge keeps
// the newer write at a path and the other one beside it as a conflict copy.
// It orders the two writes by mtime, raised to the time of the side commit
// before the one that carries the write. A box resumed from memory can commit
// a file it never changed (the version it was given before it slept) as its
// own write, at its wake: storage then dates that old text at the wake, and it
// wins over every save made while the box slept. The newer save becomes the
// conflict copy. (Platinum `hosts/host-agent/internal/volimg/merge.go`,
// `writeTime` and the drive-mode "both non-dirs" rule of `PlanJobOpts`.)
//
// The scanner reads the path's history on the head line to tell this apart
// from a real concurrent edit:
//
//  - `restored`: a merge put the path's text at head, that same text was
//    already at the path before the copy's text was, and the copy's text was
//    at the path after it. The box sent back an old version: the copy's text
//    goes back to the path (an API write, which the box's mount pulls down),
//    and the copy is removed.
//  - null: anything else. A real edit on both sides, or a copy that holds an
//    old version beside a text an API write put there: an editor that loaded
//    the stale text (before this check restored it) and saved it again makes
//    that shape too, and then the copy is the only visible trace of the lost
//    save. The copy stays for a person.

/** The storage calls the check needs, over one volume. */
export interface StaleConflictStore {
  /** Head-line commits, newest first. */
  commits(): Promise<Array<{ id: string; kind: string }>>;
  /** The file's version and size at a commit (head when `at` is absent); null when it does not exist there. */
  stat(path: string, at?: string): Promise<{ version: string | null; size: number } | null>;
  read(path: string, at?: string): Promise<Uint8Array>;
  /** Writes the bytes only while the file is at `ifMatch`. */
  write(path: string, bytes: Uint8Array, ifMatch: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export type StaleConflictOutcome = 'restored' | null;

/** Larger files are left to a person: the check reads every version it compares. */
export const STALE_CHECK_LIMIT = 4 * 1024 * 1024;

const equal = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b));

export async function settleStaleConflict(store: StaleConflictStore, copy: string, original: string): Promise<StaleConflictOutcome> {
  const [kept, aside] = await Promise.all([store.stat(original), store.stat(copy)]);
  if (!kept?.version || !aside || kept.size > STALE_CHECK_LIMIT || aside.size > STALE_CHECK_LIMIT) return null;
  const [keptBytes, asideBytes] = await Promise.all([store.read(original), store.read(copy)]);
  if (equal(keptBytes, asideBytes)) return null; // a duplicate: the scanner closes it as redundant

  const commits = await store.commits();
  const versions = new Array<{ version: string | null; size: number } | null>(commits.length).fill(null);
  for (let i = 0; i < commits.length; i += 16) {
    await Promise.all(commits.slice(i, i + 16).map(async (c, j) => {
      versions[i + j] = await store.stat(original, c.id);
    }));
  }
  // Bytes are read once per version, and only when the size can match.
  const bytes = new Map<string, Promise<Uint8Array>>();
  const holds = async (i: number, want: Uint8Array): Promise<boolean> => {
    const v = versions[i];
    if (!v?.version || v.size !== want.byteLength) return false;
    if (!bytes.has(v.version)) bytes.set(v.version, store.read(original, commits[i]!.id));
    return equal(await bytes.get(v.version)!, want);
  };

  // The run of commits, newest first, at which the path holds the kept text.
  let k = 0;
  while (k < commits.length && (await holds(k, keptBytes))) k++;
  if (k === 0) return null; // head moved since the scan read it, or history does not reach it
  const introducedBy = commits[k - 1]!.kind;

  let asideAt = -1;
  for (let i = k; i < commits.length; i++) {
    if (await holds(i, asideBytes)) {
      asideAt = i;
      break;
    }
  }
  if (asideAt < 0) return null; // the copy's text was never at the path: a real edit

  if (introducedBy !== 'merge') return null;
  for (let i = asideAt + 1; i < commits.length; i++) {
    if (await holds(i, keptBytes)) {
      await store.write(original, asideBytes, kept.version);
      await store.remove(copy);
      return 'restored';
    }
  }
  return null; // the box's text is new: a real concurrent edit
}
