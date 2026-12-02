/**
 * The git half of the config import (Config Volume Plan P3.2): the config
 * paths at the default-branch tip, pinned to ONE commit, classified, checked
 * and sized before any content is read. The volume half is
 * `config-volume/import.ts`.
 *
 * `tip()` fetches the default branch once and pins its commit. It reads the
 * tree with modes and blob ids, resolves what every config reader needs
 * (`config-paths.ts`), and refuses ({@link ConfigImportRefusedError}) before
 * any content read when:
 * - the manifest is not YAML, or its imports do not resolve;
 * - a path a reader needs lies under `memory/` or `apps/<slug>/`;
 * - the git store rejects a config path (`normalizeTreePath`);
 * - a config symlink does not lead to a regular file of the same commit;
 * - the release closure is over the release builder's bounds, or the agent
 *   set does not compile;
 * - the fetch of the config blobs fails, or a file or the tree is over the
 *   caps of plan decision D4 (sizes from one `git cat-file --batch-check`).
 *
 * `read()` reads each file by the blob id `tip()` listed: a push after
 * `tip()` cannot change what it reads. A symlink to a file is read as that
 * file's bytes and mode.
 */
import { posix } from 'node:path';
import {
  legacyOpencodeConfigDir,
  manifestCandidatePaths,
  ManifestImportError,
  ManifestSyntaxError,
  parseLegacyToml,
  parseManifestText,
  parseYamlText,
} from '@kortix/manifest-schema';
import { logger } from '../../lib/logger';
import { isObjectFetchTooLarge } from '../../shared/over-limit-memo';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { resolvePostmanSource } from '../../connectors/postman-source';
import { readManifestEvals, resolveSuite } from '../evals/config';
import { isRepoFileNotFoundError, readManifestFromRepo, readRepoFile, resolveCommitSha } from '../git';
import { findLastGoodManifestCommit } from '../git/files';
import { ensureCommitTrees, ensureStoreObjects, isGitOperationError, normalizeTreePath, refreshMirror, runGitBuffer } from '../git/mirror';
import { blobSizes } from '../git/object-store';
import type { GitBackedProject } from '../git/types';
import { CompileAgentConfigError } from '../lib/compile-agent-config';
import { withProjectGitAuth } from '../lib/git';
import { parsesAsYaml } from '../manifest-io';
import {
  CONFIG_PATH_CLASSES,
  configPathClass,
  configReferences,
  isContentPath,
  referencePath,
  repositorySpecs,
  type ConfigPathClass,
} from './config-paths';
import { lazyGitProject, type AuthResolver, type ConfigStoreProject } from './git';

/** One config file's bytes at most (plan decision D4); equal to the store's own cap (`CONFIG_FILE_MAX_BYTES`). */
export const CONFIG_IMPORT_FILE_MAX_BYTES = 5 * 1024 * 1024;
/** One config tree's bytes at most (plan decision D4). */
export const CONFIG_IMPORT_TREE_MAX_BYTES = 100 * 1024 * 1024;
/** Links one symlink chain follows at most. */
const MAX_LINK_HOPS = 8;
/** Git file reads in flight per import. */
const READ_CONCURRENCY = 8;
/** Paths a refusal carries at most. */
const MAX_REFUSAL_PATHS = 200;

export type ConfigImportRefusal =
  | 'project_not_found'
  | 'config_import_no_repository'
  | 'config_volume_on'
  | 'config_import_use_script'
  | 'config_import_head_moved'
  | 'config_import_removes_unsupported'
  | 'config_import_manifest_invalid'
  | 'config_import_manifest_imports_unresolved'
  | 'config_import_agents_invalid'
  | 'config_import_content_conflict'
  | 'config_import_path_rejected'
  | 'config_import_symlink_unsupported'
  | 'config_import_closure_too_large'
  | 'config_import_busy'
  | 'config_import_fetch_failed'
  | 'config_import_file_too_large'
  | 'config_import_tree_too_large';

/** What a refusal names for the operator. No refusal holds file content. */
export interface ConfigImportRefusalDetail {
  /** The pinned commit, when the refusal came after `tip()` pinned it. */
  git_sha?: string;
  /** The newest earlier commit whose manifest parses (`findLastGoodManifestCommit`); null when none exists. */
  last_good_commit?: string | null;
  /** The paths the refusal is about, sorted, at most {@link MAX_REFUSAL_PATHS}. */
  paths?: string[];
  /** The cap a size refusal names, in bytes. */
  limit_bytes?: number;
}

/** The import refused before it wrote anything. `status` is the HTTP status the route answers. */
export class ConfigImportRefusedError extends Error {
  constructor(
    readonly code: ConfigImportRefusal,
    readonly status: 404 | 409 | 413 | 502 | 503,
    message: string,
    readonly detail: ConfigImportRefusalDetail = {},
  ) {
    super(message);
    this.name = 'ConfigImportRefusedError';
  }
}

const refusalPaths = (paths: Iterable<string>) => [...paths].sort().slice(0, MAX_REFUSAL_PATHS);

/** One config file at the pinned commit, as `tip()` found it. */
export interface GitConfigFile {
  path: string;
  /** The blob read for it: its own, or for a symlink the blob of the file it leads to. */
  oid: string;
  size: number;
  mode: 0o644 | 0o755;
  class: ConfigPathClass;
  /** True when the path is a symlink to a file. */
  link: boolean;
}

export type ConfigClassCounts = Record<ConfigPathClass, number>;

export interface GitConfigTip {
  /** The pinned commit: the default-branch tip when `tip()` ran. */
  sha: string;
  /** Every config file at `sha`, sorted by path. */
  files: GitConfigFile[];
  /** The manifest file read at `sha`; null when the workspace has none. */
  manifestPath: string | null;
  bytes: number;
  classes: ConfigClassCounts;
  links: number;
  executables: number;
}

export interface GitConfigImportReader {
  tip(): Promise<GitConfigTip>;
  /** The exact bytes of every file of `tip`, in its order. */
  read(tip: GitConfigTip): Promise<Array<{ path: string; bytes: Uint8Array; mode: 0o644 | 0o755 }>>;
}

export interface GitConfigImportOptions {
  /** The `dockerfile_path` of each sandbox template row of the workspace. */
  templateDockerfiles?: readonly string[];
  resolveAuth?: AuthResolver;
}

/** One blob entry of a tree: its git mode (`100644`, `100755`, `120000`) and id. */
interface TreeEntry {
  mode: string;
  oid: string;
}

/** Every blob of the tree of `sha`, by path. A submodule (type `commit`) is not a file. */
async function treeEntries(repoPath: string, sha: string): Promise<Map<string, TreeEntry>> {
  await ensureCommitTrees(repoPath, [sha]);
  const { stdout } = await runGitBuffer(['ls-tree', '-r', '-z', '--full-tree', sha], repoPath, false, undefined, undefined, undefined, undefined, undefined, 256 * 1024 * 1024);
  const entries = new Map<string, TreeEntry>();
  for (const record of stdout.toString('utf8').split('\0')) {
    const match = /^(\d+) (\w+) ([0-9a-f]{40})\t([\s\S]+)$/.exec(record);
    if (match && match[2] === 'blob') entries.set(match[4]!, { mode: match[1]!, oid: match[3]! });
  }
  return entries;
}

/** What the manifest at `sha` is: its path and merged document, or null when the workspace has none. Refuses one that does not read. */
async function manifestAt(project: GitBackedProject, sha: string) {
  const candidates = manifestCandidatePaths(project.manifestPath);
  let found: Awaited<ReturnType<typeof readManifestFromRepo>>;
  try {
    found = await readManifestFromRepo(project, candidates, sha, { strictRef: true });
  } catch (err) {
    if (!(err instanceof ManifestImportError)) throw err;
    throw new ConfigImportRefusedError(
      'config_import_manifest_imports_unresolved',
      409,
      `The manifest's imports do not resolve at ${sha}: ${err.message}. Fix the imports in git, then import again.`,
      { git_sha: sha },
    );
  }
  if (!found) return null;
  const invalid = async (reason: string, isGood: (text: string) => boolean) => {
    const lastGood = await findLastGoodManifestCommit(project, found.path, sha, isGood);
    return new ConfigImportRefusedError(
      'config_import_manifest_invalid',
      409,
      `${found.path} at ${sha} does not parse (${reason}). Sessions run the manifest of the last good commit${lastGood ? ` (${lastGood})` : ''}; fix the file in git, then import again.`,
      { git_sha: sha, last_good_commit: lastGood, paths: [found.path] },
    );
  };
  if (found.legacy?.error) {
    throw await invalid(found.legacy.error, (text) => {
      try {
        parseLegacyToml(text);
        return true;
      } catch {
        return false;
      }
    });
  }
  try {
    return { found, raw: parseManifestText(found.content) };
  } catch (err) {
    if (!(err instanceof ManifestSyntaxError)) throw err;
    throw await invalid(err.message, parsesAsYaml);
  }
}

/** The files and folders the readers of the manifest and of the workspace's rows name at `sha`. */
async function referencesAt(
  project: GitBackedProject,
  sha: string,
  manifest: Awaited<ReturnType<typeof manifestAt>>,
  templateDockerfiles: readonly string[],
): Promise<{ files: Set<string>; folders: string[] }> {
  const { files, folders } = manifest
    ? configReferences(manifest.raw, manifest.found.imports?.files.map((f) => f.path) ?? [])
    : { files: new Set<string>(), folders: new Set<string>() };
  const file = (value: unknown) => {
    const path = referencePath(value);
    if (path) files.add(path);
  };
  const folder = (value: unknown) => {
    const path = referencePath(value);
    if (path) folders.add(path);
  };
  for (const path of templateDockerfiles) file(path);
  if (manifest?.found.legacy) {
    // The legacy conversion reads the OpenCode folder the root file names, and the files it lists as replaced.
    const root = manifest.found.path.endsWith('.toml') ? parseLegacyToml(manifest.found.rootContent) : parseYamlText(manifest.found.rootContent);
    folder(legacyOpencodeConfigDir(root));
    for (const path of manifest.found.legacy.deletes) file(path);
  }
  if (manifest) {
    // The eval reader: each suite as the job planner resolves it (its `config:` file, then its repository task sources).
    const { suites } = await readManifestEvals(project, sha);
    for (const suite of suites) {
      const resolved = await resolveSuite(project, sha, suite);
      file(resolved.configPath);
      for (const source of [...(resolved.config?.tasks ?? []), ...(resolved.config?.datasets ?? [])]) {
        if (!source.git_url) folder(source.path);
      }
    }
    // A repository Postman spec: every file the Postman reader loads for it.
    for (const { provider, spec } of repositorySpecs(manifest.raw)) {
      if (provider === 'postman') for (const path of await postmanFiles(project, sha, spec)) file(path);
    }
  }
  return { files, folders: [...folders] };
}

/** The repository files `resolvePostmanSource` loads for `spec` at `sha`. A git failure other than "not found" propagates. */
async function postmanFiles(project: GitBackedProject, sha: string, spec: string): Promise<string[]> {
  const loaded: string[] = [];
  let failure: unknown = null;
  const load = async (source: string): Promise<string> => {
    const path = referencePath(source);
    if (!path) throw new Error(`${source} is not a repository path`);
    try {
      const text = await readRepoFile(project, path, sha);
      loaded.push(path);
      return text;
    } catch (err) {
      if (!isRepoFileNotFoundError(err)) failure ??= err;
      throw err;
    }
  };
  try {
    await resolvePostmanSource(spec, load);
  } catch {
    // A spec the Postman reader cannot use fails there the same way; the files it loaded are still kept.
  }
  if (failure) throw failure;
  return loaded;
}

/** The files the release builder lists for any agent at `sha`. Refuses past its bounds and for an agent set that does not compile. */
async function closureAt(project: GitBackedProject, repoPath: string, sha: string): Promise<Set<string>> {
  // Loaded on use: the builder pulls in the release machinery (tree threads, the archive store).
  const { agentReleaseClosure, ConfigArchiveTooLargeError, TreeJobBusyError, TreeJobTimeoutError } = await import('../../config-releases/builder');
  try {
    return new Set(await agentReleaseClosure(project, repoPath, sha));
  } catch (err) {
    if (err instanceof ConfigArchiveTooLargeError || isObjectFetchTooLarge(err)) {
      throw new ConfigImportRefusedError('config_import_closure_too_large', 413, `The files an agent release needs at ${sha} are over the release builder's bounds.`, { git_sha: sha });
    }
    if (err instanceof TreeJobBusyError || err instanceof TreeJobTimeoutError) {
      throw new ConfigImportRefusedError('config_import_busy', 503, `The release builder is busy; run the import again.`, { git_sha: sha });
    }
    if (err instanceof CompileAgentConfigError) {
      throw new ConfigImportRefusedError('config_import_agents_invalid', 409, `The agents of the manifest at ${sha} do not compile: ${err.message}`, { git_sha: sha });
    }
    throw err;
  }
}

/** True when the git store and the volume accept `path` as it is (`normalizeTreePath`, the rule both use). */
function storePathOk(path: string): boolean {
  try {
    return normalizeTreePath(path) === path;
  } catch {
    return false;
  }
}

/** The text of each blob of `oids` (link targets: a few bytes each). */
async function readSmallBlobs(repoPath: string, oids: readonly string[]): Promise<Map<string, string>> {
  await ensureStoreObjects(repoPath, oids, { maxBytes: 1024 * 1024 });
  const out = new Map<string, string>();
  await mapWithConcurrency([...new Set(oids)], READ_CONCURRENCY, async (oid) => {
    const { stdout } = await runGitBuffer(['cat-file', 'blob', oid], repoPath, false, undefined, undefined, undefined, undefined, undefined, 64 * 1024);
    out.set(oid, stdout.toString('utf8'));
  });
  return out;
}

/**
 * The regular file each symlink of `links` leads to, following a chain of at
 * most {@link MAX_LINK_HOPS} links; refuses a link to a folder, a dangling
 * link, a link out of the repository, and a loop.
 */
async function resolveLinks(repoPath: string, sha: string, entries: Map<string, TreeEntry>, links: readonly string[]): Promise<Map<string, TreeEntry>> {
  const targets = new Map<string, string>();
  const resolved = new Map<string, TreeEntry>();
  const bad: string[] = [];
  let pending = links.map((link) => ({ link, at: link, hops: 0 }));
  while (pending.length) {
    const unread = pending.map((p) => entries.get(p.at)!.oid).filter((oid) => !targets.has(oid));
    for (const [oid, text] of await readSmallBlobs(repoPath, unread)) targets.set(oid, text);
    const next: typeof pending = [];
    for (const p of pending) {
      const text = targets.get(entries.get(p.at)!.oid) ?? '';
      const to = posix.normalize(posix.join(posix.dirname(p.at), text));
      const target = entries.get(to);
      if (!text || text.startsWith('/') || to === '..' || to.startsWith('../') || to === '.' || !target || p.hops >= MAX_LINK_HOPS) bad.push(p.link);
      else if (target.mode === '120000') next.push({ link: p.link, at: to, hops: p.hops + 1 });
      else resolved.set(p.link, target);
    }
    pending = next;
  }
  if (bad.length) {
    throw new ConfigImportRefusedError(
      'config_import_symlink_unsupported',
      409,
      `${bad.length} config symlink(s) at ${sha} do not lead to a file of the same commit (a folder, a missing path, a path out of the repository, or a loop): ${refusalPaths(bad).slice(0, 5).join(', ')}`,
      { git_sha: sha, paths: refusalPaths(bad) },
    );
  }
  return resolved;
}

const emptyCounts = (): ConfigClassCounts => Object.fromEntries(CONFIG_PATH_CLASSES.map((c) => [c, 0])) as ConfigClassCounts;

export function gitConfigImportReader(project: ConfigStoreProject, opts: GitConfigImportOptions = {}): GitConfigImportReader {
  const git = lazyGitProject(project, opts.resolveAuth ?? withProjectGitAuth);
  return {
    async tip() {
      const authed = await git();
      // A forced refresh: the import copies the remote's tip, not this replica's last fetch.
      const sha = await resolveCommitSha(authed, undefined, true);
      const repoPath = await refreshMirror(authed, false, { freshRef: sha });
      const entries = await treeEntries(repoPath, sha);
      const manifest = await manifestAt(authed, sha);
      const references = await referencesAt(authed, sha, manifest, opts.templateDockerfiles ?? []);
      const closure = await closureAt(authed, repoPath, sha);
      const rules = { manifestPath: authed.manifestPath, references, closure };

      const picked: Array<{ path: string; entry: TreeEntry; class: ConfigPathClass }> = [];
      const conflicts: string[] = [];
      const rejected: string[] = [];
      for (const [path, entry] of entries) {
        const cls = configPathClass(path, rules);
        if (!cls) continue;
        if (isContentPath(path)) conflicts.push(path);
        else if (!storePathOk(path)) rejected.push(path);
        else picked.push({ path, entry, class: cls });
      }
      if (conflicts.length) {
        throw new ConfigImportRefusedError(
          'config_import_content_conflict',
          409,
          `${conflicts.length} file(s) a config reader needs at ${sha} lie under memory/ or apps/<slug>/, which stay workspace content: ${refusalPaths(conflicts).slice(0, 5).join(', ')}. Move them in git, then import again.`,
          { git_sha: sha, paths: refusalPaths(conflicts) },
        );
      }
      if (rejected.length) {
        throw new ConfigImportRefusedError(
          'config_import_path_rejected',
          409,
          `${rejected.length} config path(s) at ${sha} are not paths the config volume accepts (a ".." in a name): ${refusalPaths(rejected).slice(0, 5).join(', ')}. Rename them in git, then import again.`,
          { git_sha: sha, paths: refusalPaths(rejected) },
        );
      }
      const linked = await resolveLinks(repoPath, sha, entries, picked.filter((p) => p.entry.mode === '120000').map((p) => p.path));

      const sources = picked.map((p) => ({ ...p, source: linked.get(p.path) ?? p.entry }));
      const oids = [...new Set(sources.map((s) => s.source.oid))];
      try {
        await ensureStoreObjects(repoPath, oids, { maxBytes: CONFIG_IMPORT_TREE_MAX_BYTES });
      } catch (err) {
        if (isObjectFetchTooLarge(err)) {
          throw new ConfigImportRefusedError('config_import_tree_too_large', 413, `The config files at ${sha} are over the ${CONFIG_IMPORT_TREE_MAX_BYTES}-byte limit of one config tree.`, {
            git_sha: sha,
            limit_bytes: CONFIG_IMPORT_TREE_MAX_BYTES,
          });
        }
        logger.warn(`[config-import] fetching ${oids.length} config blobs of project ${authed.projectId} at ${sha} failed`, { error: err instanceof Error ? err.message : String(err) });
        throw new ConfigImportRefusedError('config_import_fetch_failed', 502, `The git store could not fetch the ${oids.length} config files at ${sha}; run the import again.`, { git_sha: sha });
      }
      const sizes = await blobSizes(repoPath, oids);
      const missing = sources.filter((s) => !sizes.has(s.source.oid)).map((s) => s.path);
      if (missing.length) {
        throw new ConfigImportRefusedError('config_import_fetch_failed', 502, `The git store holds no content for ${missing.length} config file(s) at ${sha} after the fetch; run the import again.`, {
          git_sha: sha,
          paths: refusalPaths(missing),
        });
      }
      const over = sources.filter((s) => sizes.get(s.source.oid)! > CONFIG_IMPORT_FILE_MAX_BYTES).map((s) => s.path);
      if (over.length) {
        throw new ConfigImportRefusedError(
          'config_import_file_too_large',
          413,
          `${over.length} config file(s) at ${sha} are over the ${CONFIG_IMPORT_FILE_MAX_BYTES}-byte limit of one config file: ${refusalPaths(over).slice(0, 5).join(', ')}`,
          { git_sha: sha, paths: refusalPaths(over), limit_bytes: CONFIG_IMPORT_FILE_MAX_BYTES },
        );
      }
      const bytes = sources.reduce((n, s) => n + sizes.get(s.source.oid)!, 0);
      if (bytes > CONFIG_IMPORT_TREE_MAX_BYTES) {
        throw new ConfigImportRefusedError('config_import_tree_too_large', 413, `The config files at ${sha} hold ${bytes} bytes, over the ${CONFIG_IMPORT_TREE_MAX_BYTES}-byte limit of one config tree.`, {
          git_sha: sha,
          limit_bytes: CONFIG_IMPORT_TREE_MAX_BYTES,
        });
      }

      const files: GitConfigFile[] = sources
        .map((s) => ({
          path: s.path,
          oid: s.source.oid,
          size: sizes.get(s.source.oid)!,
          mode: s.source.mode === '100755' ? (0o755 as const) : (0o644 as const),
          class: s.class,
          link: linked.has(s.path),
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const classes = emptyCounts();
      for (const f of files) classes[f.class] += 1;
      return {
        sha,
        files,
        manifestPath: manifest?.found.path ?? null,
        bytes,
        classes,
        links: files.filter((f) => f.link).length,
        executables: files.filter((f) => f.mode === 0o755).length,
      };
    },
    async read(tip) {
      const authed = await git();
      const repoPath = await refreshMirror(authed, false, { freshRef: tip.sha });
      return mapWithConcurrency(tip.files, READ_CONCURRENCY, async (file) => {
        try {
          const { stdout } = await runGitBuffer(['cat-file', 'blob', file.oid], repoPath, false, undefined, undefined, undefined, undefined, undefined, CONFIG_IMPORT_FILE_MAX_BYTES + 1);
          if (stdout.byteLength !== file.size) throw new Error(`git read ${stdout.byteLength} bytes for ${file.path} at ${tip.sha}, not the ${file.size} it listed`);
          return { path: file.path, bytes: new Uint8Array(stdout), mode: file.mode };
        } catch (err) {
          if (isGitOperationError(err) && err.outputTooLarge) throw new Error(`The config file ${file.path} at ${tip.sha} is over ${CONFIG_IMPORT_FILE_MAX_BYTES} bytes`);
          throw err;
        }
      });
    },
  };
}
