/**
 * The git store behind the config seams: a version id is the commit sha on
 * the project's default branch. Every method delegates to the existing git
 * function, unchanged: this file adds no git call and no SQL.
 */
import { manifestCandidatePaths } from '@kortix/manifest-schema';
import { listRepoFiles, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../git/commit-writer';
import { normalizeTreePath } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { readManifest } from '../manifest-io';
import type { ConfigSource, ConfigWrite, ConfigWriteResult, ConfigWriter } from './types';

export function gitConfigSource(project: GitBackedProject): ConfigSource {
  return {
    head: () => resolveCommitSha(project),
    readFile: (path, opts) => readRepoFile(project, path, opts?.at),
    readTree: (opts) => listRepoFiles(project, opts?.at, opts?.prefix),
    readManifest: (opts) => readManifest(project, opts),
    readManifestAt: (at, opts) => readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), at, opts),
  };
}

/** The paths the commit touches, as the writer normalizes them. */
function touchedPaths(write: ConfigWrite): string[] {
  return [...write.files.map((file) => file.path), ...write.removes]
    .map((path) => normalizeTreePath(path))
    .filter((path): path is string => Boolean(path));
}

export function gitConfigWriter(project: GitBackedProject): ConfigWriter {
  return {
    async applyChange(write: ConfigWrite): Promise<ConfigWriteResult> {
      let commitSha: string;
      try {
        ({ commitSha } = await commitMultipleFilesToBranch(project, {
          files: write.files,
          deletes: write.removes,
          message: write.message,
          authorName: write.author.label,
          ...(write.base === undefined ? {} : { expectedCommit: write.base }),
        }));
      } catch (err) {
        if (err instanceof GitFileRevisionConflictError) return { status: 'base_moved' };
        throw err;
      }
      return {
        status: 'applied',
        version: {
          id: commitSha,
          author: write.author,
          message: write.message,
          created_at: new Date().toISOString(),
          paths: touchedPaths(write),
        },
      };
    },
  };
}
