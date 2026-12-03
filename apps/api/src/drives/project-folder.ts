// The workspace's project folder in its Files (`PROJECT_FOLDER_DIR`, `/Project`;
// Config Volume Plan P6.1): the files of its repository that are not config,
// copied in by the project folder import
// (projects/config-volume/project-folder-import.ts). Kortix owns its access, and
// the access copies git's rule, so nobody reads more than git lets them read:
//
// - A session mounts it (one mount slot, right after its person's own folder)
//   when the flag `config_volume` resolves on, the import made the folder
//   (project metadata `project_folder`), and the session has repository access
//   (`repository_access`, projects/lib/session-repository-access.ts: its
//   agent's grant holds `project.gitops.read` and its launcher holds
//   `project.file.read`). Read-write when the Git proxy would take the
//   session's push to its own branch (`sessionMayPushOwnBranch`), else read-only.
// - A person sees it through a grant computed per request, never stored:
//   `read` with `project.file.read`, `write` with `project.file.write` and
//   `project.gitops.push` (what `PUT /workspaces/:id/files/content` asks).
//   Project admins keep the admin rule (folders.ts).
// - No grant names it: `PUT /drives/:id/access` refuses the folder and every
//   path under it (`projectFolderGrantRefused`).
//
// It does not need `shared_drives`: the folder mounts by path, not by grant.
// With the flag off, nothing here runs a query: the mount plan reads the
// project row once, as it did for `shared_drives` alone.

import { accountTokens, projectSessions } from '@kortix/db';
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForToken } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { db } from '../shared/db';
import { metadataMerge, projectsView, updateProjectRows } from '../workspaces/rows';
import { type FolderGrant, type FolderLevel, pathWithinFolder } from './folders';

export { PROJECT_FOLDER_DIR };

/** The project metadata key the import writes before its first file: Kortix made `/Project` and owns it. */
export const PROJECT_FOLDER_METADATA_KEY = 'project_folder';

/**
 * Record that the import made the project folder, before its first write:
 * `{ made_at, git_sha }` under {@link PROJECT_FOLDER_METADATA_KEY}, in one
 * statement that keeps every other key. A later import keeps the first record.
 */
export async function markProjectFolderMade(projectId: string, gitSha: string): Promise<void> {
  await updateProjectRows(and(eq(projectsView.projectId, projectId), sql`${projectsView.metadata} -> ${PROJECT_FOLDER_METADATA_KEY} is null`), {
    metadata: metadataMerge({ [PROJECT_FOLDER_METADATA_KEY]: { made_at: new Date().toISOString(), git_sha: gitSha } }),
  });
}

/**
 * Where the project folder sorts in a session's mount plan: after the
 * person's own folder (always first), before the folders granted to the
 * agent and the thread's folder (0) and the person's own grants (2).
 */
export const PROJECT_FOLDER_MOUNT_PRIORITY = -1;

/** The import made the folder: the metadata names when. */
export function projectFolderMade(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const value = (metadata as Record<string, unknown>)[PROJECT_FOLDER_METADATA_KEY];
  return !!value && typeof value === 'object' && typeof (value as Record<string, unknown>).made_at === 'string';
}

/** What a project's Files depend on in its row: the two flags, and whether Kortix made the project folder. */
export interface ProjectDriveState {
  /** `shared_drives` resolves on: folders mount through grants to the session's agent. */
  sharedDrives: boolean;
  /** `config_volume` resolves on. */
  configVolume: boolean;
  /** The import made `/Project` (it may be empty). */
  projectFolderMade: boolean;
}

/** The project folder is live: the flag resolves on and the import made it. */
export const projectFolderLive = (state: ProjectDriveState): boolean => state.configVolume && state.projectFolderMade;

/**
 * The project row's drive facts, in ONE statement: the same one
 * `projectFeatureFlagEnabled` runs for one flag, so a mount plan with the
 * flag off runs exactly the SQL it ran before the project folder existed.
 * Unknown project: everything off.
 */
export async function projectDriveState(projectId: string): Promise<ProjectDriveState> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row) return { sharedDrives: false, configVolume: false, projectFolderMade: false };
  return {
    sharedDrives: resolveFeatureFlag(row.metadata, 'shared_drives'),
    configVolume: resolveFeatureFlag(row.metadata, 'config_volume'),
    projectFolderMade: projectFolderMade(row.metadata),
  };
}

/**
 * Would the Git proxy take this session's push to its own branch right now?
 * The checks of `authorizeGitProxy` (projects/lib/git.ts) for a session's
 * sandbox token, in its order:
 *   1. the token's box is `provisioning` or `active` in the project: a mount
 *      exists only on such a box, so the plan does not ask;
 *   2. the session has repository access: the caller passes the stored value;
 *   3. the session has a branch (`project_sessions.branch_name`);
 *   4. the session has an active, unrevoked token (`account_tokens`);
 *   5. that token's actor (its owner's project role ∩ its agent's grant)
 *      holds `project.gitops.read`;
 *   6. the ref policy takes a session's push to its own branch from any
 *      session (git-proxy/ref-policy.ts), so nothing more is asked.
 */
export async function sessionMayPushOwnBranch(input: { accountId: string; projectId: string; sessionId: string }): Promise<boolean> {
  const [session] = await db
    .select({ branchName: projectSessions.branchName })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, input.sessionId),
        eq(projectSessions.projectId, input.projectId),
        eq(projectSessions.accountId, input.accountId),
      ),
    )
    .limit(1);
  if (!session?.branchName) return false;
  const [token] = await db
    .select({ userId: accountTokens.userId, tokenId: accountTokens.tokenId })
    .from(accountTokens)
    .where(
      and(
        eq(accountTokens.sessionId, input.sessionId),
        eq(accountTokens.accountId, input.accountId),
        eq(accountTokens.status, 'active'),
        isNull(accountTokens.revokedAt),
      ),
    )
    .limit(1);
  if (!token?.userId) return false;
  const verdict = await authorize(await actorForToken(token.userId, input.accountId, token.tokenId), PROJECT_ACTIONS.PROJECT_GITOPS_READ, {
    type: 'project',
    id: input.projectId,
  });
  return verdict.allowed;
}

/**
 * The level a session mounts the project folder at, or null: not mounted.
 * The caller checked {@link projectFolderLive}. `metadata` is the session
 * row's: its stored repository access, decided by the rule of
 * projects/lib/session-repository-access.ts and decided again at that rule's
 * points (a refusing gate, a config-release request, a new box).
 */
export async function sessionProjectFolderLevel(input: {
  accountId: string;
  projectId: string;
  sessionId: string;
  metadata: unknown;
}): Promise<FolderLevel | null> {
  // Loaded here: the projects surface must not load with the drive service.
  const { repositoryAccessFromSessionMetadata } = await import('../projects/surface');
  if (!repositoryAccessFromSessionMetadata(input.metadata)) return null;
  return (await sessionMayPushOwnBranch(input)) ? 'write' : 'read';
}

/** The project actions a person's project folder grant follows (`PUT files/content` asks the last two). */
export type ProjectFolderRight = typeof PROJECT_ACTIONS.PROJECT_FILE_READ | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE | typeof PROJECT_ACTIONS.PROJECT_GITOPS_PUSH;

/** A person's level on the project folder: `write` with file write and git push, `read` with file read, else none. */
export async function personProjectFolderLevel(may: (action: ProjectFolderRight) => Promise<boolean>): Promise<FolderLevel | null> {
  const [read, write, push] = await Promise.all([
    may(PROJECT_ACTIONS.PROJECT_FILE_READ),
    may(PROJECT_ACTIONS.PROJECT_FILE_WRITE),
    may(PROJECT_ACTIONS.PROJECT_GITOPS_PUSH),
  ]);
  if (write && push) return 'write';
  return read ? 'read' : null;
}

/** The grant Kortix computes for one request and never stores (the Spaces pattern of `driveSubjectFor`). */
export function projectFolderGrant(userId: string, level: FolderLevel): FolderGrant {
  return { path: PROJECT_FOLDER_DIR, level, principalType: 'user', principalId: userId, source: 'system' };
}

/** `PUT /drives/:id/access` refuses the folder and everything under it while Kortix owns it or the flag is on. */
export function projectFolderGrantRefused(path: string, state: ProjectDriveState): boolean {
  return pathWithinFolder(path, PROJECT_FOLDER_DIR) && (state.projectFolderMade || state.configVolume);
}
