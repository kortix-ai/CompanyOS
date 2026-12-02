/**
 * The git store behind the config seams: a version id is the full commit sha
 * on the project's default branch. Every method delegates to the existing git
 * function, unchanged. Apart from resolving git auth lazily (the same
 * `withProjectGitAuth` a call site runs today), this file adds no git call and
 * no SQL.
 */
import { manifestCandidatePaths } from '@kortix/manifest-schema';
import { listRepoFiles, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/commit-writer';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import { readManifest } from '../manifest-io';
import {
  ConfigVersionInvalidError,
  type ConfigSource,
  type ConfigWrite,
  type ConfigWriteResult,
  type ConfigWriter,
} from './types';

/**
 * What a call site passes to the factories:
 * - a `ProjectRow` without git auth: the store runs `withProjectGitAuth` on
 *   its first method call, once per instance;
 * - a `ProjectRow` with git auth (the `withProjectGitAuth` result), or any
 *   `GitBackedProject`: used as is, no second auth round.
 */
export type ConfigStoreProject = ProjectRow | GitBackedProject;

type AuthResolver = (row: ProjectRow) => Promise<GitBackedProject>;

/** A row is a `ProjectRow` (not a bare `GitBackedProject`) when it carries `accountId`. */
function isProjectRow(project: ConfigStoreProject): project is ProjectRow {
  return 'accountId' in project;
}

/** Same rule as the call sites that skip a second auth round today (`trigger-manifest.ts`). */
function hasResolvedGitAuth(project: ProjectRow): boolean {
  return 'gitAuthToken' in project || 'gitAuthHeaders' in project;
}

/** The authed git project, resolved on first use and then shared by every method. */
function lazyGitProject(project: ConfigStoreProject, resolveAuth: AuthResolver): () => Promise<GitBackedProject> {
  if (!isProjectRow(project) || hasResolvedGitAuth(project)) {
    const ready = Promise.resolve<GitBackedProject>(project);
    return () => ready;
  }
  let pending: Promise<GitBackedProject> | undefined;
  return () => (pending ??= resolveAuth(project));
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** A git version id is a full commit sha: never a branch name, and never empty (which would read the head). */
function versionAt(at: string | undefined): string | undefined {
  if (at === undefined) return undefined;
  if (!FULL_SHA.test(at)) throw new ConfigVersionInvalidError(at, 'a git store version is a full 40-hex commit sha');
  return at;
}

export function gitConfigSource(project: ConfigStoreProject, resolveAuth: AuthResolver = withProjectGitAuth): ConfigSource {
  const git = lazyGitProject(project, resolveAuth);
  return {
    head: async () => resolveCommitSha(await git()),
    readFile: async (path, opts) => {
      const at = versionAt(opts?.at);
      return readRepoFile(await git(), path, at);
    },
    readTree: async (opts) => {
      const at = versionAt(opts?.at);
      return listRepoFiles(await git(), at, opts?.prefix);
    },
    readManifest: async (opts) => readManifest(await git(), opts),
    readManifestAt: async (at, opts) => {
      const version = versionAt(at)!;
      const authed = await git();
      return readManifestFromRepo(authed, manifestCandidatePaths(authed.manifestPath), version, opts);
    },
  };
}

export function gitConfigWriter(project: ConfigStoreProject, resolveAuth: AuthResolver = withProjectGitAuth): ConfigWriter {
  const git = lazyGitProject(project, resolveAuth);
  return {
    async applyChange(write: ConfigWrite): Promise<ConfigWriteResult> {
      const base = versionAt(write.base);
      let commitSha: string;
      try {
        ({ commitSha } = await commitMultipleFilesToBranch(await git(), {
          files: write.files,
          deletes: write.removes,
          message: write.message,
          authorName: write.author.label,
          ...(base === undefined ? {} : { expectedCommit: base }),
        }));
      } catch (err) {
        if (err instanceof GitFileRevisionConflictError) return { status: 'head_moved' };
        throw err;
      }
      return {
        status: 'applied',
        version: { id: commitSha, author: write.author, message: write.message, created_at: new Date().toISOString() },
      };
    },
  };
}
