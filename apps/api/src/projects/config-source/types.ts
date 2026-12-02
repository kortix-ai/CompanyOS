/**
 * The seams between the API and the store that holds a workspace's config
 * (`kortix.yaml`, `agents/`, `skills/`, prompts, `workflows/`, `tools/` …).
 *
 * Two stores implement them: git (today, every project) and the config volume
 * (a project with the `config_volume` flag, added later). Code above the seam
 * reads and writes config without knowing which store is behind it. Get one
 * with `configSourceFor` / `configWriterFor` (./index.ts).
 *
 * A version id names one saved state of the whole config. Git: the full
 * 40-hex commit sha on the project's default branch. Volume: the id of a
 * config volume version. Reads take an optional `at` version; without it they
 * read the head.
 */
import type { ResolvedManifest } from '@kortix/manifest-schema';
import type { ConfigAuthor, ConfigChangeApplied, ConfigChangeFile, ConfigVersionId } from '@kortix/api-contract';
import type { ProjectFileEntry } from '../git/types';
import type { ParsedManifest } from '../trigger-types';

/** A version id that this store cannot name a version with. Both stores throw it before any read or write. */
export class ConfigVersionInvalidError extends Error {
  constructor(readonly version: string, reason: string) {
    super(`Invalid config version "${version}": ${reason}`);
    this.name = 'ConfigVersionInvalidError';
  }
}

/** How fresh a git store read must be. `true` fetches; `'tip-proof'` fetches only when the remote tip moved. */
export type ConfigGitRefresh = boolean | 'tip-proof';

/** Options of {@link ConfigSource.readManifest}: the ones call sites pass today. */
export interface ConfigManifestReadOptions {
  /**
   * Both stores: a read that fails throws instead of answering null, so an
   * authorization read never mistakes an unreadable store for a blank project.
   */
  rethrowReadErrors?: boolean;
  /** Git store only; the volume store ignores it. Refresh the mirror before the read. */
  forceRefresh?: ConfigGitRefresh;
  /** Git store only; the volume store ignores it. Reuse this replica's last read while one `ls-remote` shows the same tip. */
  reuseAtTip?: boolean;
}

/** Options of {@link ConfigSource.readManifestAt}: the ones call sites pass today. */
export interface ConfigManifestAtOptions {
  /** Both stores: a version that does not exist throws instead of answering null. */
  strictRef?: boolean;
  /** Both stores. Default true. False returns the root file alone, imports unresolved: only for a caller degrading after a `ManifestImportError`. */
  resolveImports?: boolean;
  /** Git store only; the volume store ignores it. Refresh the mirror before the read. */
  forceRefresh?: ConfigGitRefresh;
}

/** A manifest in a legacy format (`kortix_version` 1 or 2, or `kortix.toml`), read as the latest shape. */
export interface ConfigManifestLegacy {
  from: 1 | 2;
  /** Path → the text a reader uses for it. */
  overlay: Record<string, string>;
  /** What the latest shape has no place for. */
  dropped: string[];
  /** The legacy files the first write deletes. */
  deletes: string[];
  /** Set when the legacy file could not be read at all. */
  error?: string;
}

/**
 * The manifest file at one version. The names are the ones the callers of
 * the git read use today, so a call site moves without a rename.
 */
export interface ConfigManifestFile {
  /** The candidate path that exists (`kortix.yaml` before `kortix.yml`). */
  path: string;
  /** The text: the merged document when the manifest declares `imports:`, else the file itself. */
  content: string;
  /** The id of the root file's content. Git: its blob id. */
  sha: string;
  /** The candidate paths, normalized, in priority order. */
  candidatePaths: string[];
  /** The version id the file was read at (git: the commit sha). Null when the git store could not resolve it. */
  commit: string | null;
  /** The root file's own text. Equals `content` without imports. */
  rootContent: string;
  /** Set only when the manifest declares `imports:`. */
  imports?: ResolvedManifest;
  /** Set when the file is in a legacy format; `content` is then its conversion. */
  legacy?: ConfigManifestLegacy;
}

/** Reads a project's config. */
export interface ConfigSource {
  /**
   * The id of the newest version. Read at this id for a consistent view
   * across several reads.
   * Git: the default-branch tip in this replica's mirror; it can lag the
   * remote by one mirror refresh interval, and a write through this API is
   * visible at once. Volume: the head id in Postgres. Throws when the store
   * has no version yet.
   */
  head(): Promise<ConfigVersionId>;

  /**
   * One file's text at `at` (default: head).
   * Throws `ConfigVersionInvalidError` for an `at` this store cannot name,
   * `RepoFileNotFoundError` when the file does not exist at that version, and
   * another error when the read itself failed.
   */
  readFile(path: string, opts?: { at?: ConfigVersionId }): Promise<string>;

  /**
   * Every file (no directories) at `at` (default: head), as repo-relative
   * paths. `prefix` names a directory: `agents` and `agents/` list everything
   * under `agents/`; a partial name matches nothing (`agent` lists nothing).
   * An empty list when nothing is there. Throws `ConfigVersionInvalidError`
   * for an `at` this store cannot name.
   */
  readTree(opts?: { at?: ConfigVersionId; prefix?: string }): Promise<ProjectFileEntry[]>;

  /**
   * The parsed manifest at head, with imports resolved. Null when the config
   * has no manifest, or when the read failed and `rethrowReadErrors` is not
   * set. A manifest that does not parse reads as the newest earlier version
   * that does, marked `fallback`; with none it throws `ManifestSyntaxError`.
   * A broken import throws `ManifestImportError`.
   */
  readManifest(opts?: ConfigManifestReadOptions): Promise<ParsedManifest | null>;

  /**
   * The manifest file at version `at`. Null when no manifest exists at that
   * version, or (without `strictRef`) when the version does not exist. A
   * broken import throws `ManifestImportError`. Throws
   * `ConfigVersionInvalidError` for an `at` this store cannot name.
   */
  readManifestAt(at: ConfigVersionId, opts?: ConfigManifestAtOptions): Promise<ConfigManifestFile | null>;
}

/** One version to save. */
export interface ConfigWrite {
  /** Files to write, whole. */
  files: ConfigChangeFile[];
  /** Repo-relative paths to remove. */
  removes: string[];
  /**
   * The head the writer read. The write saves only while the head is still
   * this version, and answers `head_moved` otherwise, also when another write
   * wins the race to save first.
   * Omitted, git: the change saves on the default-branch tip the writer
   * fetches; a concurrent push between that fetch and the push throws the
   * git error, with no retry.
   */
  base?: ConfigVersionId;
  /** Git: only `label` reaches the commit, as author and committer name. */
  author: ConfigAuthor;
  message: string;
}

/** `applied` with the new version, or `head_moved`: the head is no longer `base` and nothing was saved. */
export type ConfigWriteResult = ConfigChangeApplied | { status: 'head_moved' };

/** Saves config. */
export interface ConfigWriter {
  /**
   * Save `files` and `removes` as ONE new version on `base`, with `author`
   * and `message`, or answer `head_moved` and save nothing. The whole change
   * becomes visible at once or not at all. Any other failure throws.
   *
   * Who owns the checks around the save:
   * - Git (today's behavior, inside this call): the workspace validator runs
   *   when the manifest declares `config_validator` (it needs a request
   *   context) and throws `ManifestWriteRefusedError` on a refusal; after the
   *   push the write schedules the config publish and notifies sessions that
   *   the base moved. `version.created_at` is the API's clock when the push
   *   returned: reading the commit's own date would cost another git call.
   * - Volume (later): validation and the notify run above this seam, in
   *   `applyConfigChange`; the writer only saves.
   */
  applyChange(write: ConfigWrite): Promise<ConfigWriteResult>;
}
