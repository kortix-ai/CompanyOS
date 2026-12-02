/**
 * The git half of the config import (Config Volume Plan P3.2): the config
 * paths at the default-branch tip, read at ONE pinned commit, as exact bytes.
 * The volume half is `config-volume/import.ts`.
 *
 * `tip()` fetches the default branch once and pins its commit; `read()` reads
 * every file at that commit, never at the branch name, so a push during the
 * import cannot mix two commits into one version.
 */
import { manifestCandidatePaths, parseManifestText } from '@kortix/manifest-schema';
import { listRepoFiles, readManifestFromRepo, resolveCommitSha } from '../git';
import { prefetchRepoFiles } from '../git/files';
import { isGitOperationError, refreshMirror, runGitBuffer } from '../git/mirror';
import type { GitBackedProject } from '../git/types';
import { withProjectGitAuth } from '../lib/git';
import { logger } from '../../lib/logger';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { NO_CONFIG_REFERENCES, configReferences, isConfigPath, type ConfigReferences } from './config-paths';
import { lazyGitProject, type AuthResolver, type ConfigStoreProject } from './git';

/** Git file reads in flight per import. */
const READ_CONCURRENCY = 8;
/** One config file's bytes at most, as a file read of the file browser (`git/files.ts`). */
const FILE_MAX_BYTES = 64 * 1024 * 1024;

export interface GitConfigTip {
  /** The pinned commit: the default-branch tip when `tip()` ran. */
  sha: string;
  /** Every config path at `sha`, sorted. */
  paths: string[];
  /** False when the manifest at `sha` did not parse: `paths` then holds no path the manifest names. */
  manifestParsed: boolean;
}

export interface GitConfigImportReader {
  tip(): Promise<GitConfigTip>;
  /** The exact bytes of `paths` at `sha`, in the order given. */
  read(sha: string, paths: readonly string[]): Promise<Array<{ path: string; bytes: Uint8Array }>>;
}

/** What the manifest at `sha` names; no references when it does not parse (a broken import keeps the root file's). */
async function referencesAt(
  project: GitBackedProject,
  sha: string,
): Promise<{ references: ConfigReferences; parsed: boolean }> {
  const candidates = manifestCandidatePaths(project.manifestPath);
  let manifest: Awaited<ReturnType<typeof readManifestFromRepo>>;
  try {
    manifest = await readManifestFromRepo(project, candidates, sha, { strictRef: true });
  } catch (err) {
    logger.warn(`[config-import] the manifest imports of project ${project.projectId} at ${sha} do not resolve; reading the root file alone`, {
      error: err instanceof Error ? err.message : String(err),
    });
    manifest = await readManifestFromRepo(project, candidates, sha, { strictRef: true, resolveImports: false }).catch(() => null);
  }
  if (!manifest) return { references: NO_CONFIG_REFERENCES, parsed: false };
  try {
    const raw = parseManifestText(manifest.content);
    return { references: configReferences(raw, manifest.imports?.files.map((f) => f.path) ?? []), parsed: true };
  } catch {
    return { references: NO_CONFIG_REFERENCES, parsed: false };
  }
}

export function gitConfigImportReader(project: ConfigStoreProject, resolveAuth: AuthResolver = withProjectGitAuth): GitConfigImportReader {
  const git = lazyGitProject(project, resolveAuth);
  return {
    async tip() {
      const authed = await git();
      // A forced refresh: the import copies the remote's tip, not this replica's last fetch.
      const sha = await resolveCommitSha(authed, undefined, true);
      const [listing, manifest] = await Promise.all([listRepoFiles(authed, sha), referencesAt(authed, sha)]);
      const rules = { manifestPath: authed.manifestPath, references: manifest.references };
      const paths = listing
        .map((entry) => entry.path)
        .filter((path) => isConfigPath(path, rules))
        .sort();
      return { sha, paths, manifestParsed: manifest.parsed };
    },
    async read(sha, paths) {
      const authed = await git();
      // One fetch of every blob a partial store lacks, then one `cat-file` per
      // file: `readRepoFileBytes` runs four git processes per file (measured
      // 2026-12-02: 7.4 s for 300 files). A blob the prefetch missed is
      // fetched by `runGitBuffer` itself.
      await prefetchRepoFiles(authed, paths, sha);
      const repoPath = await refreshMirror(authed);
      return mapWithConcurrency(paths, READ_CONCURRENCY, async (path) => {
        try {
          const { stdout } = await runGitBuffer(['cat-file', 'blob', `${sha}:${path}`], repoPath, false, undefined, undefined, undefined, undefined, undefined, FILE_MAX_BYTES);
          return { path, bytes: new Uint8Array(stdout) };
        } catch (err) {
          if (isGitOperationError(err) && err.outputTooLarge) throw new Error(`The config file ${path} at ${sha} is over ${FILE_MAX_BYTES} bytes`);
          throw err;
        }
      });
    },
  };
}
