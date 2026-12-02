/**
 * The config import (Config Volume Plan P3.2): the config paths at the
 * default-branch tip of a workspace's git repository become a version of its
 * config volume, by author `Import` with the message `Import from git <sha>`.
 *
 * Idempotent by comparing trees, never by a version's message: Platinum does
 * not store the message yet, and it answers a save of bytes equal to the head
 * with a new commit. The import builds `path, size, sha256` for every config
 * file in git and on the volume head:
 * - equal lists: zero writes, `already_imported`;
 * - different: ONE version with only the new and changed files, saved with
 *   the head it compared against as its `base`.
 *
 * Refusals (nothing is written):
 * - the project has the flag `config_volume` on: the volume is the truth, and
 *   an import would write git's older state over it ({@link ConfigImportRefusedError} `config_volume_on`, 409);
 * - a file on the volume head is not a config path in git any more: a removal
 *   needs Platinum to remove in the same commit (plan task P2.3), so the
 *   import throws {@link ConfigRemovesUnsupportedError};
 * - more config files than `maxFiles` (the route's limit): `config_import_too_large`, 413,
 *   which names the batch script.
 *
 * After a save, the import reads every file back at the new version and
 * compares the tree hash with git's. The import writes nothing in Postgres
 * beyond what `ensureConfigVolume` and `saveConfigVersionBytes` write (the
 * volume row and its head), and it never changes the `config_volume` flag.
 */
import { createHash } from 'node:crypto';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { logger } from '../../lib/logger';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { gitConfigImportReader, type GitConfigImportReader, type GitConfigTip } from '../config-source';
import { loadProjectRow } from '../lib/project-access';
import {
  ConfigRemovesUnsupportedError,
  ensureConfigVolume,
  readConfigFileBytes,
  readConfigTree,
  reconcileConfigHead,
  saveConfigVersionBytes,
  type ConfigVolume,
} from './index';

export { CONFIG_SAVE_MAY_HAVE_LANDED, ConfigRemovesUnsupportedError } from './index';
export { DriveStorageError } from '../../drives/volumes';

export const CONFIG_IMPORT_AUTHOR = { kind: 'system', id: 'import', label: 'Import' } as const;

/** The batch script for a tree the route refuses, as an operator runs it from `apps/api`. */
export const CONFIG_IMPORT_SCRIPT = 'src/scripts/config-volume-import.ts';

/**
 * The most config files the synchronous route imports; the API answers
 * within 25 s. Measured 2026-12-02 against Platinum production from a laptop
 * in Europe, every file new to Platinum's block store: a first import of 300
 * files took 11.8 s, of 600 files 23.1 s (about 38 ms per file: half the
 * block uploads, half the read-back); a re-run 5.1 s and 10.0 s. Workspaces
 * measured in plan task P0.1: p50 155, p99 312, max 1,717 config files. A
 * larger tree goes through the batch script.
 */
export const CONFIG_IMPORT_ROUTE_MAX_FILES = 500;

/** Volume reads in flight per import. */
const READ_CONCURRENCY = 8;

export type ConfigImportRefusal = 'project_not_found' | 'config_import_no_repository' | 'config_volume_on' | 'config_import_too_large' | 'config_import_head_moved';

/** The import refused before it wrote anything. `status` is the HTTP status the route answers. */
export class ConfigImportRefusedError extends Error {
  constructor(
    readonly code: ConfigImportRefusal,
    readonly status: 404 | 409 | 413,
    message: string,
  ) {
    super(message);
    this.name = 'ConfigImportRefusedError';
  }
}

/** The version saved, but its files read back differ from git. */
export class ConfigImportVerifyError extends Error {
  constructor(
    readonly versionId: string,
    readonly paths: string[],
  ) {
    super(`The config import saved version ${versionId}, but ${paths.length} file(s) read back differ from git: ${paths.slice(0, 5).join(', ')}`);
    this.name = 'ConfigImportVerifyError';
  }
}

/** One file of a tree, as the tree hash takes it. */
export interface ConfigTreeEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface ConfigImportResult {
  project_id: string | null;
  git_sha: string;
  status: 'imported' | 'already_imported';
  /** The volume version that holds git's config tree: the new version, or the head when nothing changed. */
  version_id: string | null;
  /** Config files and their bytes in git (equal to the volume at `version_id`). */
  files: number;
  bytes: number;
  /** Files the import saved (new or changed); 0 when already imported. */
  changed_files: number;
  changed_bytes: number;
  /** sha256 over the sorted lines `path NUL size NUL sha256(bytes)`; see {@link configTreeHash}. */
  tree_sha256: string;
  /** False when the manifest at `git_sha` did not parse: the files it names outside the fixed config paths were not imported. */
  manifest_parsed: boolean;
  timings_ms: { git: number; volume_read: number; save: number; verify: number };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** sha256 (hex) over the entries sorted by path, one line `path NUL size NUL sha256` each, every line ending in `\n`. */
export function configTreeHash(entries: readonly ConfigTreeEntry[]): string {
  const hash = createHash('sha256');
  for (const e of [...entries].sort(byPath)) hash.update(`${e.path}\0${e.size}\0${e.sha256}\n`);
  return hash.digest('hex');
}

/**
 * The volume's tree at `at` as entries. `known` holds entries already read;
 * a file whose size differs from `want` is not read (it differs anyway).
 */
async function volumeTree(cv: ConfigVolume, at: string | undefined, want: Map<string, ConfigTreeEntry>): Promise<ConfigTreeEntry[]> {
  const listed = await readConfigTree(cv, at ? { at } : {});
  return mapWithConcurrency(listed, READ_CONCURRENCY, async (entry) => {
    const size = Number(entry.size ?? 0);
    if (want.get(entry.path)?.size !== size) return { path: entry.path, size, sha256: '' };
    return { path: entry.path, size, sha256: sha256(await readConfigFileBytes(cv, entry.path, at ? { at } : {})) };
  });
}

const since = (start: number) => Math.round(performance.now() - start);

/**
 * Import the pinned git tip into `cv`. The caller checked the flag and the
 * file limit. Throws {@link ConfigRemovesUnsupportedError} when the volume
 * holds a file git does not, and `config_import_head_moved` when another
 * write moved the head during the import.
 */
export async function importGitTipIntoVolume(cv: ConfigVolume, reader: GitConfigImportReader, tip: GitConfigTip): Promise<ConfigImportResult> {
  const timings = { git: 0, volume_read: 0, save: 0, verify: 0 };
  let start = performance.now();
  const gitFiles = await reader.read(tip.sha, tip.paths);
  const git = new Map(gitFiles.map((f) => [f.path, { path: f.path, size: f.bytes.byteLength, sha256: sha256(f.bytes) }]));
  const gitEntries = [...git.values()];
  const tree = configTreeHash(gitEntries);
  timings.git = since(start);

  start = performance.now();
  const head = await reconcileConfigHead(cv);
  const onVolume = await volumeTree(cv, head ?? undefined, git);
  timings.volume_read = since(start);

  const removes = onVolume.filter((e) => !git.has(e.path)).map((e) => e.path);
  if (removes.length) throw new ConfigRemovesUnsupportedError(removes);
  const held = new Map(onVolume.map((e) => [e.path, e.sha256]));
  const changed = gitFiles.filter((f) => held.get(f.path) !== git.get(f.path)!.sha256);
  const result = {
    project_id: cv.projectId,
    git_sha: tip.sha,
    files: gitEntries.length,
    bytes: gitEntries.reduce((n, e) => n + e.size, 0),
    changed_files: changed.length,
    changed_bytes: changed.reduce((n, f) => n + f.bytes.byteLength, 0),
    tree_sha256: tree,
    manifest_parsed: tip.manifestParsed,
  };
  if (!changed.length) {
    logger.info(`[config-import] ${cv.volume.name}: already imported at ${head} (git ${tip.sha}, ${gitEntries.length} files)`);
    return { ...result, status: 'already_imported', version_id: head, timings_ms: timings };
  }

  start = performance.now();
  const saved = await saveConfigVersionBytes(cv, {
    files: changed,
    ...(head ? { base: head } : {}),
    author: CONFIG_IMPORT_AUTHOR,
    message: `Import from git ${tip.sha}`,
  });
  timings.save = since(start);
  if (saved.status === 'head_moved') {
    throw new ConfigImportRefusedError('config_import_head_moved', 409, `Another write moved the config volume ${cv.volume.name} during the import; run the import again`);
  }
  const version = saved.version.id;

  start = performance.now();
  const after = await volumeTree(cv, version, git);
  timings.verify = since(start);
  if (configTreeHash(after) !== tree) {
    const got = new Map(after.map((e) => [e.path, e.sha256]));
    const differ = [...new Set([...git.keys(), ...got.keys()])].filter((p) => got.get(p) !== git.get(p)?.sha256).sort();
    throw new ConfigImportVerifyError(version, differ);
  }
  logger.info(`[config-import] ${cv.volume.name}: imported git ${tip.sha} as ${version} (${changed.length} of ${gitEntries.length} files)`);
  return { ...result, status: 'imported', version_id: version, timings_ms: timings };
}

/**
 * Import the default-branch tip of a workspace's repository into its config
 * volume (created on first use). `maxFiles` refuses a larger config tree
 * before any Platinum call. `reader` replaces the git reader (tests).
 */
export async function importWorkspaceConfigFromGit(
  projectId: string,
  opts: { maxFiles?: number; reader?: GitConfigImportReader } = {},
): Promise<ConfigImportResult> {
  const row = await loadProjectRow(projectId);
  if (!row) throw new ConfigImportRefusedError('project_not_found', 404, 'Project not found');
  if (!row.repoUrl) throw new ConfigImportRefusedError('config_import_no_repository', 409, 'The project has no git repository to import from');
  if (resolveFeatureFlag(row.metadata, 'config_volume')) {
    throw new ConfigImportRefusedError(
      'config_volume_on',
      409,
      'The project reads its config from the config volume (flag config_volume is on); an import would write the git state over it',
    );
  }
  const start = performance.now();
  const reader = opts.reader ?? gitConfigImportReader(row);
  const tip = await reader.tip();
  if (opts.maxFiles !== undefined && tip.paths.length > opts.maxFiles) {
    throw new ConfigImportRefusedError(
      'config_import_too_large',
      413,
      `The config tree has ${tip.paths.length} files, over the ${opts.maxFiles} this route imports within its time limit. Run the batch script: bun run ${CONFIG_IMPORT_SCRIPT} ${projectId}`,
    );
  }
  const listed = since(start);
  const cv = await ensureConfigVolume(projectId);
  const result = await importGitTipIntoVolume(cv, reader, tip);
  return { ...result, timings_ms: { ...result.timings_ms, git: result.timings_ms.git + listed } };
}
