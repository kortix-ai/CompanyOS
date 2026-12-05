import { posix, resolve } from 'node:path';
import { PROJECT_FOLDER_APPS_DIR, PROJECT_FOLDER_DIR } from '@kortix/shared';
import { listSessionDrives, type SessionDrive } from '@kortix/sdk';

import { withKortixScope } from '../api/sdk.ts';
import { resolveProjectContext } from '../command-helpers.ts';
import type { ContextOptions } from './apps-deploy.ts';

// Where an App's source lives (Config Volume Plan P6.3).
//
// A workspace with the flag `config_volume` on keeps the files of its
// repository that are not config in the project folder of its Files
// (`/Project`, `PROJECT_FOLDER_DIR`): `apps/<name>/<path>` is at
// `Apps/<name>/<path>`. A session mounts that folder (`/drives/project`), and
// the box reports it in the session's mounts: the one mount whose folder is
// `/Project`. That mount is the signal. Without it, the source stays at
// `apps/<name>` in the checkout.
//
// `kortix.yaml` keeps `path: apps/<name>` in both cases: the path is the App's
// place in the workspace, and the rule below maps it to the folder that holds
// the bytes. An uploaded build needs no git: `deploy` archives the folder.

/** The project folder as this session's box mounts it. */
export interface ProjectFolderMount {
  mountPath: string;
  readOnly: boolean;
}

/** The session's mount of the project folder, or null: no mount means no flag, no import, or no access. */
export function projectFolderMount(drives: readonly SessionDrive[]): ProjectFolderMount | null {
  const mount = drives.find((drive) => drive.subdir === PROJECT_FOLDER_DIR);
  return mount ? { mountPath: mount.mountPath, readOnly: mount.readOnly } : null;
}

/**
 * Where the file at `repoRelative` is: `apps/<path>` is `<mount>/Apps/<path>`
 * while the box mounts the project folder; every other path, and every path
 * with no mount, is in the checkout at `repoRoot`.
 */
export function appSourcePath(repoRoot: string, repoRelative: string, folder: ProjectFolderMount | null): string {
  const relative = posix.normalize(repoRelative).replace(/\/+$/, '');
  if (folder && (relative === 'apps' || relative.startsWith('apps/'))) {
    return posix.join(folder.mountPath, PROJECT_FOLDER_APPS_DIR, relative.slice('apps'.length));
  }
  return resolve(repoRoot, repoRelative);
}

/** The session's own id when the CLI runs inside a session's box. */
function boxSessionId(): string | undefined {
  return process.env.KORTIX_SESSION_ID?.trim() || undefined;
}

const mounts = new Map<string, Promise<ProjectFolderMount | null>>();

/**
 * The project folder mount of this box's session. Outside a box (no session
 * id) there is none, and the API is not called. A failed read is an error,
 * never a quiet fall back to the checkout: that path holds no current source.
 */
export async function resolveProjectFolderMount(
  target: { auth: Parameters<typeof withKortixScope>[0]; projectId: string },
): Promise<ProjectFolderMount | null> {
  const sessionId = boxSessionId();
  if (!sessionId) return null;
  const key = `${target.projectId}:${sessionId}`;
  let pending = mounts.get(key);
  if (!pending) {
    pending = withKortixScope(target.auth, () => listSessionDrives(target.projectId, sessionId))
      .then(projectFolderMount)
      .catch((error: unknown) => {
        mounts.delete(key);
        throw new Error(
          `Could not read the folders this session mounts, so the App source folder is unknown: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    mounts.set(key, pending);
  }
  return pending;
}

/** Like {@link resolveProjectFolderMount}, for a command that has no context yet. `undefined`: the command already printed why it cannot run. */
export async function projectFolderMountFor(options: ContextOptions): Promise<ProjectFolderMount | null | undefined> {
  if (!boxSessionId()) return null;
  const resolved = await resolveProjectContext(options);
  return resolved ? resolveProjectFolderMount(resolved) : undefined;
}
