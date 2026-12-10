/**
 * The Files names the config tree takes while `path_access` is on
 * (Drive-style Access Plan A2.1, PR6a; decision AD30, open).
 *
 * With `path_access` on, the Files tree's top folders `/Agents`, `/Skills`
 * and `/Config` show the workspace's config (projects/config-tree.ts). A
 * Drive folder of the same name would be hidden behind them, and a session
 * mounts a folder under its folded name (`folderMountName`,
 * drives/folders.ts: NFKD, lowercase, punctuation to `-`), so `agents`,
 * `Agents.` and `/Ａgents` collide too. A name that only looks like one
 * (`/Аgents` with a Cyrillic `А`, an invisible character inside) would list
 * beside the real folder. So:
 * - the switch of `path_access` to on refuses with 409
 *   `files_reserved_name_taken`, naming the folders, while the Drive holds
 *   one at its top level (`refuseReservedDriveNames`, before the agent
 *   split: nothing changes on refusal);
 * - while the flag is on, the Drive routes refuse to create, rename, move or
 *   share into such a top-level name (same code).
 * The one switch is {@link reservedDriveName}.
 */
import { CONFIG_TREE_FOLDERS } from '../iam/path-access';
import { folderMountName } from './folders';
import { findProjectDrive, listFolderGrants, readDriveVolume } from './service';
import { listVolumeFiles } from './volumes';

/** The code of every refusal of a reserved name. */
export const FILES_RESERVED_NAME_CODE = 'files_reserved_name_taken';

/** Default-ignorable code points (zero-width spaces and joiners, the soft hyphen, the BOM, variation selectors): invisible in a name. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * Letters that look like the Latin letters of `agents`, `skills` and
 * `config`, after NFKD and lowercase: Cyrillic and Greek lookalikes and the
 * Latin script variants (UTS #39 confusables, those letters only).
 */
const LOOKALIKE: Record<string, string> = {
  'а': 'a', 'α': 'a', 'ɑ': 'a',
  'с': 'c', 'ϲ': 'c', 'ᴄ': 'c',
  'е': 'e', 'ε': 'e',
  'ɡ': 'g', 'ԍ': 'g', 'ց': 'g',
  'і': 'i', 'ι': 'i', 'ı': 'i', 'ӏ': 'l',
  'к': 'k', 'κ': 'k', 'ĸ': 'k',
  'ո': 'n', 'η': 'n', 'ν': 'n',
  'о': 'o', 'ο': 'o', 'σ': 'o', 'օ': 'o',
  'ѕ': 's', 'ꜱ': 's',
  'т': 't', 'τ': 't',
  'ғ': 'f', 'ϝ': 'f',
};

/**
 * The name a top-level folder name stands for: `folderMountName`'s fold
 * (NFKD, lowercase, every run of other characters one `-`, none at either
 * end) of the name without its invisible characters.
 */
function foldedName(name: string): string {
  return folderMountName(`/${name.replace(INVISIBLE, '')}`);
}

/**
 * The confusable skeleton of a top-level folder name: {@link foldedName}
 * after each lookalike letter becomes its Latin letter, with `1`, `i` and
 * `l` one letter and `0` the letter `o`, as they look alike.
 */
function skeletonOf(name: string): string {
  const latin = [...name.replace(INVISIBLE, '').normalize('NFKD').toLowerCase()].map((ch) => LOOKALIKE[ch] ?? ch).join('');
  return foldedName(latin).replace(/[1il]/g, 'l').replace(/0/g, 'o');
}

const RESERVED = new Set(CONFIG_TREE_FOLDERS.map((folder) => foldedName(folder.slice(1))));
const RESERVED_SKELETONS = new Set(CONFIG_TREE_FOLDERS.map((folder) => skeletonOf(folder.slice(1))));

/**
 * Decision AD30 (open; built as recommended): the Drive's top-level folder
 * that Files path `path` is in or names, when its name stands for one the
 * config tree takes while `path_access` is on (`agents`, `skills`,
 * `config`): in any case, with punctuation, spaces or invisible characters
 * around or in it as a session's mount name folds them ({@link foldedName}),
 * or spelled with letters that look like those ({@link skeletonOf}):
 * `/agents` for `/agents/notes.md`. Null for any other path. Every refusal
 * of a reserved name (the switch and the Drive routes) asks this function
 * alone: another answer of AD30 (e.g. allow the names and let the config
 * tree hide the Drive's folder) is a change here.
 */
export function reservedDriveName(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  if (!top) return null;
  return RESERVED.has(foldedName(top)) || RESERVED_SKELETONS.has(skeletonOf(top)) ? `/${top}` : null;
}

/** The answer of a Drive route that would create a reserved name: 409, naming the folder. */
export function reservedNameMessage(folders: readonly string[]): string {
  const named = folders.join(', ');
  return (
    `With Drive-style access on, the top folders ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, in any spelling of their names. ` +
    `Files cannot hold ${named} at its top level: use another name.`
  );
}

/** The switch of `path_access` to on, refused while the Drive holds a reserved top-level name: the features routes answer 409 with `folders`. */
export class FilesReservedNameError extends Error {
  readonly status = 409 as const;
  readonly code = FILES_RESERVED_NAME_CODE;
  constructor(readonly folders: string[]) {
    super(
      `Files holds ${folders.join(', ')} at its top level. With Drive-style access on, ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, in any spelling of their names. ` +
        'Rename or move those folders first, then turn path_access on again. Nothing was changed.',
    );
    this.name = 'FilesReservedNameError';
  }
}

/** The answer of the two `features` routes for {@link FilesReservedNameError}; null for any other error. */
export function filesReservedNameHttpAnswer(err: unknown): { status: 409; body: Record<string, unknown> } | null {
  if (!(err instanceof FilesReservedNameError)) return null;
  return { status: err.status, body: { error: err.message, code: err.code, folders: err.folders } };
}

/**
 * The reserved top-level names the project's Drive holds, in byte order: a
 * top-level entry of its volume (a folder, or a file), and a folder that
 * exists only as a grant so far (`listFolderGrants`, as the Files listing
 * shows it). Empty for a project with no drive or no volume yet. One drive
 * read, one grant read and one listing of `/`.
 */
export async function reservedDriveNamesInUse(projectId: string): Promise<string[]> {
  const drive = await findProjectDrive(projectId);
  if (!drive) return [];
  const [entries, grants] = await Promise.all([readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false), () => []), listFolderGrants(drive)]);
  const names = new Set<string>();
  for (const path of [...entries.map((e) => e.path), ...grants.map((g) => g.path)]) {
    const name = reservedDriveName(path);
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Throws {@link FilesReservedNameError} while the project's Drive holds a reserved top-level name ({@link reservedDriveNamesInUse}). */
export async function refuseReservedDriveNames(projectId: string): Promise<void> {
  const folders = await reservedDriveNamesInUse(projectId);
  if (folders.length) throw new FilesReservedNameError(folders);
}
