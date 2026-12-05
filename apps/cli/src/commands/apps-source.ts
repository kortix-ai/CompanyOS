import { realpathSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { expectRelativePathOrAbsent, type ManifestIssue } from '@kortix/manifest-schema';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { getSessionDrives, type KortixProject, type SessionDrives } from '@kortix/sdk';

import { kortixFromAuth, withKortixScope } from '../api/sdk.ts';
import { sandboxEnvValue } from '../api/sandbox-env.ts';
import { resolveProjectContext } from '../command-helpers.ts';
import { hasTerminalControl, terminalSafe } from '../token-denial.ts';
import type { ContextOptions } from './apps-deploy.ts';

// Where an App's source lives (Config Volume Plan P6.3).
//
// A workspace keeps the files of its repository that are not config in the
// project folder of its Files (`/Project`, `PROJECT_FOLDER_DIR`) once the
// folder is live. The rule is the API's (`projectFolderLive` in
// apps/api/src/drives/project-folder.ts), and it has two inputs:
//
//   1. the workspace's flag `config_volume` is on (`experimental.config_volume`
//      of the project the SDK reads), AND
//   2. the project folder import made the folder (`metadata.project_folder.made_at`).
//
// Only then does the CLI read the session's mount at `/Project` (a box mounts
// it at `/drives/project`). Before the import, a root folder named Project
// that a person shared mounts at the same path: it is not the project folder,
// and the checkout's `apps/<slug>/` is the source. Live with no mount
// (`skipped` as too_large, unavailable, region or moving, or not listed) is an
// error, never a read of the checkout: the checkout holds only the copy from
// the import commit.
//
// `kortix.yaml` keeps `path: apps/<name>` in both cases: the path is the App's
// place in the workspace, and the rule maps it to the folder that holds the
// bytes. A config path is never in the project folder.

// The import's rules, copied: keep them in step with `projectFolderPath` in
// apps/api/src/projects/config-volume/project-folder-import.ts (where a file of
// the commit lands) and with `configPathClass` in
// apps/api/src/projects/config-source/config-paths.ts (the files the config
// volume holds, which the import leaves off the Drive). The CLI copies the
// convention folders. The manifest names and the root AGENTS.md and CLAUDE.md
// are config too, but an App's path is a folder or an archive, never one of
// them. The `reference` and `closure` classes need the API's readers.
// apps-source.test.ts pins the table.

/** `CONFIG_FOLDERS` of config-paths.ts. */
const CONFIG_FOLDERS = ['agents/', 'skills/', 'workflows/', 'tools/', 'evals/', 'prompts/', 'commands/', 'connectors/', 'triggers/', 'harnesses/opencode/', '.kortix/opencode/'];

/** Where the import puts the file at the repository path `path`, or null: the file is config. */
function importedFilePath(path: string): string | null {
  if (CONFIG_FOLDERS.some((folder) => path.startsWith(folder))) return null;
  const [first, ...rest] = path.split('/');
  if (first === 'memory' && rest.length >= 1) return `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}/${rest.join('/')}`;
  // A file directly in `apps/` is no App's: it keeps its path.
  if (first === 'apps' && rest.length >= 2) return `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}/${rest.join('/')}`;
  return `${PROJECT_FOLDER_DIR}/${path}`;
}

/**
 * Where the project folder holds an App's `path`: a folder, or an archive
 * (`.tar.gz`, `.tgz`; the deploy takes nothing else). A folder is where the
 * import puts the files in it. Null when the path is config: it stays in the
 * checkout and on the config volume. Throws for the whole repository, for a
 * path outside it, and for `apps` itself: the import splits that folder (each
 * `apps/<x>/` to `/Project/Apps/<x>`, a file directly in it to
 * `/Project/apps`), so it is no one folder of the project folder.
 */
export function projectFolderPath(repoRelative: string): string | null {
  const relative = posix.normalize(repoRelative).replace(/\/+$/, '');
  if (relative === '.' || relative === '') throw new Error(`The path "${repoRelative}" is the whole repository. The project folder holds only the files that are not config: name the App's own folder.`);
  if (relative === '..' || relative.startsWith('../') || relative.startsWith('/')) throw new Error(`The path "${repoRelative}" is outside the repository.`);
  if (relative === 'apps') throw new Error(`The path "${repoRelative}" is the folder of every App, not one App. Name the App's own folder (apps/<slug>).`);
  if (/\.(?:tar\.gz|tgz)$/i.test(relative)) return importedFilePath(relative);
  const file = importedFilePath(`${relative}/file`);
  return file === null ? null : posix.dirname(file);
}

/** The project folder as this session's box mounts it, and the workspace it belongs to. */
export interface ProjectFolderMount {
  mountPath: string;
  readOnly: boolean;
  projectId: string;
}

/**
 * Where an App's files are. `drive`: in the project folder mount. `checkout`:
 * in the checkout. `config`: in the checkout although the project folder is
 * live, because the path is config.
 */
export interface SourceFolder {
  path: string;
  location: 'drive' | 'checkout' | 'config';
  /** For `drive`: the path in the project folder (`/Project/Apps/<slug>`). */
  drivePath?: string;
}

/**
 * Where the files at `repoRelative` are, with the project folder `folder`
 * mounted (null: the checkout at `repoRoot` holds them). The path comes from
 * kortix.yaml, which any member who commits may write, and a teammate's
 * deploy uploads the folder it names: the path is one App's folder (not the
 * whole repository), and the folder stays inside its root (the checkout, or
 * the project folder), by name and by real path.
 */
export function sourceFolder(repoRoot: string, repoRelative: unknown, folder: ProjectFolderMount | null): SourceFolder {
  // The rule `kortix validate` applies to an App path: a string, relative to the repository, no `..` segment.
  const issues: ManifestIssue[] = [];
  expectRelativePathOrAbsent(repoRelative, 'path', issues);
  // A value that is not a string is not printed: JSON keeps C1 and text-direction characters.
  if (typeof repoRelative !== 'string') throw new Error(`The App path in kortix.yaml must be a string path. Name the App's own folder in the repository (apps/<slug>).`);
  // The commands print the folder for `$(…)`.
  if (hasTerminalControl(repoRelative)) {
    // JSON shows a C0 character as `\u001b`; terminalSafe replaces what JSON leaves (C1, text direction).
    throw new Error(`The App path ${terminalSafe(JSON.stringify(repoRelative))} in kortix.yaml holds a control character. Name a folder without one.`);
  }
  if (issues[0]) throw new Error(terminalSafe(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml ${issues[0].message} Name the App's own folder in the repository (apps/<slug>).`));
  // `.` is the repository root: the checkout of whoever deploys, untracked files included.
  if (posix.normalize(repoRelative.trim()).replace(/\/+$/, '') === '.') {
    throw new Error(`The App path ${JSON.stringify(repoRelative)} in kortix.yaml is the whole repository, not one App's folder. Name the App's own folder (apps/<slug>).`);
  }
  const found = locateSourceFolder(repoRoot, repoRelative, folder);
  // A link in the checkout (committed) or in the project folder (made in Files) can still lead out.
  const real = realPath(found.path);
  if (!inside(realPath(found.location === 'drive' ? folder!.mountPath : repoRoot), real)) {
    throw new Error(terminalSafe(found.location === 'drive'
      ? `The App folder ${found.path} leads out of the project folder through a link, to ${real}. Replace the link with the App's own folder.`
      : `The App path ${JSON.stringify(repoRelative)} in kortix.yaml leads out of the repository through a link, to ${real}. Name a folder inside the repository.`));
  }
  return found;
}

function locateSourceFolder(repoRoot: string, repoRelative: string, folder: ProjectFolderMount | null): SourceFolder {
  if (!folder) return { path: resolve(repoRoot, repoRelative), location: 'checkout' };
  const drivePath = projectFolderPath(repoRelative);
  if (drivePath === null) return { path: resolve(repoRoot, repoRelative), location: 'config' };
  return { path: posix.join(folder.mountPath, drivePath.slice(PROJECT_FOLDER_DIR.length)), location: 'drive', drivePath };
}

/** `path` with every link resolved. A part that does not exist yet keeps its name, under the real path of the nearest folder that does. */
function realPath(path: string): string {
  const missing: string[] = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...missing);
    } catch {
      if (dirname(at) === at) return resolve(path);
      missing.unshift(basename(at));
    }
  }
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** `metadata.project_folder`, which the import writes (`PROJECT_FOLDER_METADATA_KEY` in apps/api/src/drives/project-folder.ts). */
function importRecord(project: Pick<KortixProject, 'metadata'>): { made_at?: unknown; git_sha?: unknown } | undefined {
  return project.metadata?.project_folder as { made_at?: unknown; git_sha?: unknown } | undefined;
}

/** The project folder is live: the flag `config_volume` is on and the import made the folder. */
export function projectFolderLive(project: Pick<KortixProject, 'experimental' | 'metadata'>): boolean {
  return project.experimental?.config_volume === true && typeof importRecord(project)?.made_at === 'string';
}

/** The commit the import copied into the project folder, or null. */
export function projectFolderImportSha(project: Pick<KortixProject, 'metadata'>): string | null {
  const sha = importRecord(project)?.git_sha;
  return typeof sha === 'string' ? sha : null;
}

/** Why the live project folder is not in the session's mounts, and what to do. Never says to use the checkout. */
export function projectFolderMissing(session: Pick<SessionDrives, 'skipped'>): Error {
  const entry = session.skipped?.find((folder) => folder.name === PROJECT_FOLDER_DIR);
  const never = 'The checkout holds only the copy from the import commit and is never read for App source.';
  const reasons: Record<string, string> = {
    too_large: 'is larger than a folder mount allows. Move large files out of it (node_modules and build output first), then start a new session.',
    unavailable: 'is not mounted yet: File storage could not mount it when the session started. It mounts when storage can; start a new session if it does not.',
    region: 'is not mounted: this session runs in another region than the workspace’s files. Start a new session.',
    moving: 'is not mounted: the workspace’s files were moving to another region when the session started. Start a new session.',
  };
  if (entry) {
    const reason = entry.reason ?? 'absent';
    return new Error(`The project folder ${PROJECT_FOLDER_DIR} (${reason}) ${reasons[reason] ?? 'did not fit in the session’s mount slots. Start a new session, or ask a workspace admin to free a slot.'} ${never}`);
  }
  return new Error(`The project folder ${PROJECT_FOLDER_DIR} is live in this workspace, but this session does not mount it and lists it nowhere as skipped. Either the session started before the import made the folder, or the session has no access to the workspace’s files (it needs repository access and the right to read files), or this Kortix instance mounts no folders in sessions. Start a new session; if the folder is still missing, ask a workspace admin for access. ${never}`);
}

/** The session id and workspace id of the box this CLI runs in; null outside a box. */
function boxIdentity(): { sessionId: string; projectId: string } | null {
  const sessionId = process.env.KORTIX_SESSION_ID?.trim();
  const projectId = sandboxEnvValue('KORTIX_PROJECT_ID')?.trim();
  return sessionId && projectId ? { sessionId, projectId } : null;
}

type Target = {
  auth: Parameters<typeof withKortixScope>[0];
  projectId: string;
  /** The project, when the caller already read it. */
  project?: KortixProject;
  /** The command that asks, for its errors: `kortix apps deploy`. */
  command: string;
};

const mounts = new Map<string, Promise<ProjectFolderMount | null>>();

/**
 * The project folder mount that holds this box's App source, or null when the
 * checkout does. Null with no API call outside a box and for another
 * workspace than the box's own. The project is read first (from
 * `target.project` when the caller holds it): unless the folder is live
 * ({@link projectFolderLive}) the drives route is not read. Live, a missing
 * mount is an error ({@link projectFolderMissing}), and so is a failed read.
 */
export async function resolveProjectFolderMount(target: Target): Promise<ProjectFolderMount | null> {
  const box = boxIdentity();
  if (!box || box.projectId !== target.projectId) return null;
  const key = `${box.projectId}:${box.sessionId}`;
  let pending = mounts.get(key);
  if (!pending) {
    pending = readMount(target, box.sessionId).catch((error: unknown) => {
      mounts.delete(key);
      throw error;
    });
    mounts.set(key, pending);
  }
  return pending;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function readMount(target: Target, sessionId: string): Promise<ProjectFolderMount | null> {
  let project = target.project;
  if (!project) {
    try {
      project = await withKortixScope(target.auth, () => kortixFromAuth(target.auth).project(target.projectId).get());
    } catch (error) {
      throw new Error(`${target.command} could not read workspace ${target.projectId}: its flag config_volume and its project folder decide where App source lives. ${message(error)}`);
    }
  }
  if (!projectFolderLive(project)) return null;
  let session: SessionDrives;
  try {
    session = await withKortixScope(target.auth, () => getSessionDrives(target.projectId, sessionId));
  } catch (error) {
    throw new Error(`${target.command} could not read the folders this session mounts, so the App source folder is unknown: ${message(error)}`);
  }
  const mount = session.drives.find((drive) => drive.subdir === PROJECT_FOLDER_DIR);
  if (!mount) throw projectFolderMissing(session);
  return { mountPath: mount.mountPath, readOnly: mount.readOnly, projectId: target.projectId };
}

/** Like {@link resolveProjectFolderMount}, for a command that has no context yet. `undefined`: the command already printed why it cannot run. */
export async function projectFolderMountFor(options: ContextOptions, command: string): Promise<ProjectFolderMount | null | undefined> {
  if (!boxIdentity()) return null;
  const resolved = await resolveProjectContext(options);
  return resolved ? resolveProjectFolderMount({ ...resolved, command }) : undefined;
}
