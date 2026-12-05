import { posix, resolve } from 'node:path';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';
import { getSessionDrives, type KortixProject, type SessionDrive, type SessionDrives } from '@kortix/sdk';

import { kortixFromAuth, withKortixScope } from '../api/sdk.ts';
import { sandboxEnvValue } from '../api/sandbox-env.ts';
import { resolveProjectContext } from '../command-helpers.ts';
import type { ContextOptions } from './apps-deploy.ts';

// Where an App's source lives (Config Volume Plan P6.3).
//
// A workspace keeps the files of its repository that are not config in the
// project folder of its Files (`/Project`, `PROJECT_FOLDER_DIR`) when its flag
// `config_volume` is on and the P6.1 import ran. A session's box mounts that
// folder (`/drives/project`). The rule has two inputs:
//
//   1. the workspace's flag `config_volume` (`experimental.config_volume` of
//      the project the SDK reads), and
//   2. the session's mount whose folder is `/Project`.
//
// The mount alone proves nothing: with the flag off an admin can share a root
// folder named Project, and it mounts at the same path. The flag alone does
// not give a path: the mount can be missing (`skipped` as too_large,
// unavailable, region or moving; no free slot; no access). The checkout still
// holds the copy from the import commit then, and it is stale: flag on and no
// mount is an error, never a read of the checkout.
//
// `kortix.yaml` keeps `path: apps/<name>` in both cases: the path is the App's
// place in the workspace, and the rule maps it to the folder that holds the
// bytes. An uploaded build needs no git: `deploy` archives the folder.

/** The project folder as this session's box mounts it. */
export interface ProjectFolderMount {
  mountPath: string;
  readOnly: boolean;
}

/** The session's mount whose folder is the project folder. Alone it is not proof of the flag; see the top of this file. */
export function projectFolderMount(drives: readonly SessionDrive[]): ProjectFolderMount | null {
  const mount = drives.find((drive) => drive.subdir === PROJECT_FOLDER_DIR);
  return mount ? { mountPath: mount.mountPath, readOnly: mount.readOnly } : null;
}

/**
 * Where the project folder import puts a repository path
 * (`projectFolderPath` in apps/api/src/projects/config-volume/project-folder-import.ts):
 * `memory/<p>` is `/Project/Memory/<p>`, `apps/<p>` is `/Project/Apps/<p>`,
 * any other path keeps its path under `/Project`. Throws for the whole
 * repository and for a path outside it: the project folder holds no such folder.
 */
export function projectFolderPath(repoRelative: string): string {
  const relative = posix.normalize(repoRelative).replace(/\/+$/, '');
  if (relative === '.' || relative === '') throw new Error(`The path "${repoRelative}" is the whole repository. The project folder holds only the files that are not config: name the App's own folder.`);
  if (relative === '..' || relative.startsWith('../') || relative.startsWith('/')) throw new Error(`The path "${repoRelative}" is outside the repository.`);
  const [first, ...rest] = relative.split('/');
  if (first === 'memory' && rest.length > 0) return `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}/${rest.join('/')}`;
  if (first === 'apps') return rest.length > 0 ? `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}/${rest.join('/')}` : `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_APPS_DIR}`;
  return `${PROJECT_FOLDER_DIR}/${relative}`;
}

/**
 * Where the file at `repoRelative` is. With the project folder mounted: under
 * the mount, where the import put it. Without: in the checkout at `repoRoot`.
 */
export function appSourcePath(repoRoot: string, repoRelative: string, folder: ProjectFolderMount | null): string {
  if (!folder) return resolve(repoRoot, repoRelative);
  return posix.join(folder.mountPath, projectFolderPath(repoRelative).slice(PROJECT_FOLDER_DIR.length));
}

/** Why the project folder is not in the session's mounts, and what to do. Never says to use the checkout. */
export function projectFolderMissing(session: Pick<SessionDrives, 'skipped'>): Error {
  const entry = session.skipped?.find((folder) => folder.name === PROJECT_FOLDER_DIR || folder.name === 'Project');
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
  return new Error(`The project folder ${PROJECT_FOLDER_DIR} is not mounted in this session, and no folder is listed as skipped: the session has no free mount slot or no access to the workspace’s files. Start a new session, or ask a workspace admin for access. ${never}`);
}

/** The session id and workspace id of the box this CLI runs in; null outside a box. */
function boxIdentity(): { sessionId: string; projectId: string } | null {
  const sessionId = process.env.KORTIX_SESSION_ID?.trim();
  const projectId = sandboxEnvValue('KORTIX_PROJECT_ID')?.trim();
  return sessionId && projectId ? { sessionId, projectId } : null;
}

type Target = { auth: Parameters<typeof withKortixScope>[0]; projectId: string; project?: KortixProject };

const mounts = new Map<string, Promise<ProjectFolderMount | null>>();

/**
 * The project folder mount that holds this box's App source, or null when the
 * checkout does. Null with no API call outside a box and for another
 * workspace than the box's own. The workspace's flag `config_volume` is read
 * first (from `target.project` when the caller holds it): with it off the
 * drives route is not read. With it on, a missing mount is an error
 * ({@link projectFolderMissing}), and so is a failed read.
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

async function readMount(target: Target, sessionId: string): Promise<ProjectFolderMount | null> {
  const project = target.project ?? (await withKortixScope(target.auth, () => kortixFromAuth(target.auth).project(target.projectId).get()));
  if (project.experimental?.config_volume !== true) return null;
  let session: SessionDrives;
  try {
    session = await withKortixScope(target.auth, () => getSessionDrives(target.projectId, sessionId));
  } catch (error) {
    throw new Error(`Could not read the folders this session mounts, so the App source folder is unknown: ${error instanceof Error ? error.message : String(error)}`);
  }
  const mount = projectFolderMount(session.drives);
  if (!mount) throw projectFolderMissing(session);
  return mount;
}

/** Like {@link resolveProjectFolderMount}, for a command that has no context yet. `undefined`: the command already printed why it cannot run. */
export async function projectFolderMountFor(options: ContextOptions): Promise<ProjectFolderMount | null | undefined> {
  if (!boxIdentity()) return null;
  const resolved = await resolveProjectContext(options);
  return resolved ? resolveProjectFolderMount(resolved) : undefined;
}
