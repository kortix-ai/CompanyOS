/**
 * The Files names the config tree takes while `path_access` is on
 * (Drive-style Access Plan A2.1, PR6a; decision AD30, open).
 *
 * With `path_access` on, the Files tree's top folders `/Agents`, `/Skills`
 * and `/Config` show the workspace's config (projects/config-tree.ts). A
 * Drive folder of the same name would be hidden behind them, and a session
 * mounts a folder under its lowercased name (`folderMountName`,
 * drives/folders.ts), so `agents` and `Agents` collide too. So:
 * - the switch of `path_access` to on refuses with 409
 *   `files_reserved_name_taken`, naming the folders, while the Drive holds
 *   one at its top level (`refuseReservedDriveNames`, before the agent
 *   split: nothing changes on refusal);
 * - while the flag is on, the Drive routes refuse to create, rename, move or
 *   share into such a top-level name (same code).
 * The one switch is {@link reservedDriveName}.
 */
import { CONFIG_TREE_FOLDERS } from '../iam/path-access';
import { findProjectDrive, listFolderGrants, readDriveVolume } from './service';
import { listVolumeFiles } from './volumes';

/** The code of every refusal of a reserved name. */
export const FILES_RESERVED_NAME_CODE = 'files_reserved_name_taken';

const RESERVED = new Set(CONFIG_TREE_FOLDERS.map((folder) => folder.slice(1).toLowerCase()));

/**
 * Decision AD30 (open; built as recommended): the Drive's top-level folder
 * that Files path `path` is in or names, when its name is one the config
 * tree takes while `path_access` is on (`agents`, `skills`, `config`, any
 * case): `/agents` for `/agents/notes.md`. Null for any other path. Every
 * refusal of a reserved name (the switch and the Drive routes) asks this
 * function alone: another answer of AD30 (e.g. allow the names and let the
 * config tree hide the Drive's folder) is a change here.
 */
export function reservedDriveName(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  return top && RESERVED.has(top.toLowerCase()) ? `/${top}` : null;
}

/** The answer of a Drive route that would create a reserved name: 409, naming the folder. */
export function reservedNameMessage(folders: readonly string[]): string {
  const named = folders.join(', ');
  return (
    `With Drive-style access on, the top folders ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, in any case of their names. ` +
    `Files cannot hold ${named} at its top level: use another name.`
  );
}

/** The switch of `path_access` to on, refused while the Drive holds a reserved top-level name: the features routes answer 409 with `folders`. */
export class FilesReservedNameError extends Error {
  readonly status = 409 as const;
  readonly code = FILES_RESERVED_NAME_CODE;
  constructor(readonly folders: string[]) {
    super(
      `Files holds ${folders.join(', ')} at its top level. With Drive-style access on, ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, in any case of their names. ` +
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
