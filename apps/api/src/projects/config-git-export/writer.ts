/**
 * The git half of the config export (Config Volume Plan P7.1): reads the
 * target branch, finds the last exported version from git itself (the
 * `Kortix-Config-Version` trailer), builds one commit per version in the
 * project's mirror, and pushes them with one lease on the tip it read.
 *
 * Built from the commit writer's lower-level steps (`hashBlobs`,
 * `authGitPush`, `readRemoteBranchTip`), not from
 * `commitMultipleFilesToBranch`: that one refuses a config write to the
 * default branch of a workspace served from its volume, which is exactly
 * what this export writes. It never force-pushes: the lease names the tip it
 * read (or "no branch"), and every commit it pushes descends from that tip.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { childProcessEnv } from '../../config';
import { hashBlobs, authGitPush, readRemoteBranchTip } from '../git/commit-writer';
import {
  ensureCommitTrees,
  hostFromRepoUrl,
  invalidateProjectMirror,
  isRemotePushPolicyRejection,
  isTransientGitMirrorError,
  lsTreeBlobs,
  noteSessionBranchPushed,
  refreshMirror,
  retryTransientGitMirror,
  runGit,
  runGitCapture,
} from '../git/mirror';
import { NO_LAZY_FETCH_ENV, runWithInput } from '../git/object-store';
import type { GitBackedProject } from '../git/types';

/** The trailer that names the config version a commit exports. */
export const CONFIG_VERSION_TRAILER = 'Kortix-Config-Version';
/** The author and committer email of every export commit: the anchor reads only commits with it. */
export const EXPORT_EMAIL = 'noreply@kortix.ai';

const TRAILER_LINE = new RegExp(`^${CONFIG_VERSION_TRAILER}: (vc_[A-Za-z0-9]+)\\s*$`, 'gm');

/** Why an export run stopped: a class, never a remote's message or repository content. */
export type ConfigExportErrorCode =
  | 'push_rejected'
  | 'tip_moved'
  | 'remote_unavailable'
  | 'git_failed'
  | 'git_auth_failed'
  | 'volume_unavailable'
  | 'validator_present'
  | 'path_invalid'
  | 'unexpected';

export class ConfigExportError extends Error {
  constructor(
    readonly code: ConfigExportErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ConfigExportError';
  }
}

/** Where the export commits: the branch, the tip it read, and the commit the next export commit descends from. */
export interface ExportTarget {
  project: GitBackedProject;
  repoPath: string;
  branch: string;
  /** The remote branch's tip as the mirror read it; null when the branch does not exist yet. */
  tip: string | null;
  /** The parent of the next commit: the tip, or (new branch) the default branch's tip; null for an empty repository. */
  parent: string | null;
  /** The newest commit with the trailer, and the version it exports; null when no commit has one. */
  exported: { versionId: string; commit: string } | null;
}

/** One config file of a version, as exact bytes and git's mode. */
export interface ExportFile {
  path: string;
  bytes: Uint8Array;
  /** `100644` or `100755`. */
  mode: '100644' | '100755';
}

/** One commit of the export: the files it writes, the paths it removes, and who and why. */
export interface ExportCommit {
  versionId: string;
  writes: ExportFile[];
  deletes: string[];
  /** Git author and committer name. */
  authorName: string;
  /** The version's time (ISO 8601): the author date. */
  authoredAt: string;
  /** The full commit message, trailers included. */
  message: string;
}

async function branchTip(repoPath: string, branch: string): Promise<string | null> {
  const tip = await runGitCapture(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoPath);
  const sha = tip.stdout.trim();
  return tip.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * The version the newest export commit on `from`'s first-parent line
 * exports, and that commit: the last `Kortix-Config-Version` line of the
 * newest commit authored by {@link EXPORT_EMAIL} whose message has one. A
 * merged side branch, a squash or a person's commit that copied the trailer
 * is never the anchor. Read from the mirror's history (commits only, no file
 * read).
 */
export async function lastExportedVersion(repoPath: string, from: string): Promise<{ versionId: string; commit: string } | null> {
  const log = await runGitCapture(
    ['log', '-1', '--first-parent', `--author=<${EXPORT_EMAIL.replace(/\./g, '\\.')}>`, '-E', `--grep=^${CONFIG_VERSION_TRAILER}: vc_`, '--format=%H%n%B', from],
    repoPath,
  );
  if (log.exitCode !== 0) throw new ConfigExportError('git_failed', 'Reading the export history failed');
  const commit = log.stdout.slice(0, 40);
  const versionId = [...log.stdout.slice(40).matchAll(TRAILER_LINE)].map((match) => match[1]!).at(-1);
  return versionId && /^[0-9a-f]{40}$/.test(commit) ? { versionId, commit } : null;
}

/**
 * Fetch the remote and read the export target: `branch`'s tip, the parent of
 * the next commit (a branch that does not exist yet starts from the default
 * branch), and the last exported version from the trailer.
 */
export async function openExportTarget(project: GitBackedProject, branch: string): Promise<ExportTarget> {
  let repoPath: string;
  try {
    repoPath = await refreshMirror(project, true);
  } catch (err) {
    throw new ConfigExportError(isTransientGitMirrorError(err) ? 'remote_unavailable' : 'git_failed', 'Fetching the repository failed', { cause: err });
  }
  const tip = await branchTip(repoPath, branch);
  const parent = tip ?? (branch === project.defaultBranch ? null : await branchTip(repoPath, project.defaultBranch));
  if (parent) await ensureCommitTrees(repoPath, [parent]);
  return { project, repoPath, branch, tip, parent, exported: parent ? await lastExportedVersion(repoPath, parent) : null };
}

/** Every file path of `commit`'s tree (blobs only), as git stores them. */
export async function treePaths(target: ExportTarget, commit: string | null): Promise<string[]> {
  if (!commit) return [];
  const listed = await runGitCapture(['ls-tree', '-r', '-z', '--full-tree', commit], target.repoPath);
  if (listed.exitCode !== 0) throw new ConfigExportError('git_failed', 'Listing the export parent failed');
  return lsTreeBlobs(listed.stdout).map((entry) => entry.path);
}

/**
 * The paths that differ between two commits (both trees in the mirror; no
 * file read). Empty when they are the same commit.
 */
export async function changedPathsBetween(target: ExportTarget, from: string, to: string): Promise<string[]> {
  if (from === to) return [];
  await ensureCommitTrees(target.repoPath, [from, to]);
  const diff = await runGitCapture(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to], target.repoPath);
  if (diff.exitCode !== 0) throw new ConfigExportError('git_failed', 'Comparing the branch with the last export failed');
  return diff.stdout.split('\0').filter(Boolean);
}

/**
 * A path git keeps in a tree: relative, no empty, `.` or `..` segment, no
 * `.git` segment (any case). `update-index --index-info` skips any other path
 * and exits 0, so the commit would silently lack it.
 */
export function isExportablePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/') || path.includes('\0')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment.toLowerCase() !== '.git');
}

/** Pathspecs per `ls-tree` call when a removal is expanded. */
const LS_TREE_CHUNK = 500;

/**
 * The files of `parent` that `deletes` name: a file path itself, and every
 * file under a folder path (a mode-0 record on a folder removes nothing).
 */
async function expandDeletes(repoPath: string, parent: string | null, deletes: string[]): Promise<string[]> {
  if (!parent || deletes.length === 0) return deletes;
  const files = new Set<string>();
  for (let i = 0; i < deletes.length; i += LS_TREE_CHUNK) {
    const listed = await runGitCapture(['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', '--full-tree', parent, '--', ...deletes.slice(i, i + LS_TREE_CHUNK)], repoPath);
    if (listed.exitCode !== 0) throw new ConfigExportError('git_failed', 'Listing the paths to remove failed');
    for (const path of listed.stdout.split('\0')) if (path) files.add(path);
  }
  return [...files];
}

/**
 * Build one commit on `parent` in the mirror: `deletes` then `writes` spliced
 * into the parent's tree through a throwaway index, in one `update-index
 * --index-info` (it replaces an entry a write conflicts with, so a file that
 * became a folder, or the reverse, builds). A removed folder removes every
 * file under it. Throws `path_invalid` before any git call when a path is
 * not one git keeps ({@link isExportablePath}). Returns its sha. Nothing is
 * pushed.
 */
export async function buildExportCommit(target: ExportTarget, parent: string | null, commit: ExportCommit): Promise<string> {
  const { repoPath } = target;
  if (![...commit.writes.map((file) => file.path), ...commit.deletes].every(isExportablePath)) {
    throw new ConfigExportError('path_invalid', 'The version holds a path git does not keep');
  }
  const deletes = await expandDeletes(repoPath, parent, commit.deletes);
  const tempDir = await mkdtemp(join(repoPath, '.kortix-export-'));
  try {
    const indexEnv = { GIT_INDEX_FILE: join(tempDir, 'index') };
    const blobs = await hashBlobs(
      commit.writes.map((file) => ({ path: file.path, content: file.bytes })),
      tempDir,
      repoPath,
    );
    await runGit(parent ? ['read-tree', parent] : ['read-tree', '--empty'], repoPath, false, null, indexEnv);
    // Mode 0 removes a path; NUL-terminated records need no quoting.
    const records = [
      ...deletes.map((path) => `0 ${'0'.repeat(40)}\t${path}\0`),
      ...blobs.map((blob, i) => `${commit.writes[i]!.mode} ${blob.sha}\t${blob.path}\0`),
    ];
    if (records.length > 0) {
      await runWithInput('git', ['update-index', '-z', '--index-info'], repoPath, records.join(''), childProcessEnv({ GIT_TERMINAL_PROMPT: '0', ...NO_LAZY_FETCH_ENV, ...indexEnv }), 60_000);
    }
    // `--missing-ok`: on a partial store the parent's unchanged files are not present; the remote holds them.
    const tree = (await runGit(['write-tree', '--missing-ok'], repoPath, false, null, indexEnv)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) throw new ConfigExportError('git_failed', 'git write-tree did not return a tree');
    const ident = {
      GIT_AUTHOR_NAME: commit.authorName,
      GIT_AUTHOR_EMAIL: EXPORT_EMAIL,
      GIT_AUTHOR_DATE: commit.authoredAt,
      GIT_COMMITTER_NAME: commit.authorName,
      GIT_COMMITTER_EMAIL: EXPORT_EMAIL,
    };
    const args = ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', commit.message];
    const sha = (await runGit(args, repoPath, false, null, ident)).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new ConfigExportError('git_failed', 'git commit-tree did not return a commit');
    return sha;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** For tests: runs after the commits are built, before the push (another writer moving the tip in between). */
let beforePushHook: ((target: ExportTarget, head: string) => Promise<void>) | null = null;
export function setConfigExportBeforePush(hook: ((target: ExportTarget, head: string) => Promise<void>) | null): void {
  beforePushHook = hook;
}

/**
 * Push `head` (a descendant of `target.tip`) to `target.branch`, with a lease
 * on the tip the target read (`--force-with-lease=<ref>:<tip>`; an empty
 * value for a branch that must not exist yet). Never a plain force. Throws
 * {@link ConfigExportError}: `tip_moved` when the remote's tip is no longer
 * the one read (the next run commits on the new tip), `push_rejected` when
 * the remote refused it by rule, `remote_unavailable` for a transient
 * failure, `git_failed` otherwise. A push that reported a failure but landed
 * resolves. After a push the mirror forgets what it proved: the default
 * branch drops every proof (`invalidateProjectMirror`); another branch (the
 * own repository's `kortix`) is marked as pushed the way a session branch
 * is, so the default branch's proofs stand.
 */
export async function pushExport(target: ExportTarget, head: string): Promise<void> {
  const { project, repoPath, branch, tip } = target;
  const forget = () => (branch === project.defaultBranch ? invalidateProjectMirror(project.projectId) : noteSessionBranchPushed(project.projectId));
  await beforePushHook?.(target, head);
  const args = ['push', '--no-thin', `--force-with-lease=refs/heads/${branch}:${tip ?? ''}`, 'origin', `${head}:refs/heads/${branch}`];
  try {
    await retryTransientGitMirror({ run: () => authGitPush(project, repoPath, args) });
  } catch (err) {
    forget();
    const remote = await readRemoteBranchTip(project, repoPath, branch, hostFromRepoUrl(project.repoUrl));
    if (remote === head) return;
    if (remote !== undefined && remote !== tip) throw new ConfigExportError('tip_moved', 'The branch moved after it was read', { cause: err });
    if (isRemotePushPolicyRejection(err)) throw new ConfigExportError('push_rejected', 'The remote refused the push', { cause: err });
    if (isTransientGitMirrorError(err) || remote === undefined) throw new ConfigExportError('remote_unavailable', 'The remote did not take the push', { cause: err });
    throw new ConfigExportError('git_failed', 'The push failed', { cause: err });
  }
  forget();
}
