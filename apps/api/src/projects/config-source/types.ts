/**
 * The seams between the API and the store that holds a workspace's config
 * (`kortix.yaml`, `agents/`, `skills/`, prompts, `workflows/`, `tools/` …).
 *
 * Two stores implement them: git (today, every project) and the config volume
 * (a project with the `config_volume` flag, added later). Code above the seam
 * reads and writes config without knowing which store is behind it. Get one
 * with `configSourceFor` / `configWriterFor` (./index.ts).
 *
 * A version id names one saved state of the whole config. Git: the commit sha
 * on the project's default branch. Volume: the id of a config volume version.
 * Reads take an optional `at` version; without it they read the head.
 */
import type { ConfigAuthor, ConfigChangeFile, ConfigChangeResult, ConfigVersionId } from '@kortix/api-contract';
import type { readManifestFromRepo } from '../git';
import type { ProjectFileEntry } from '../git/types';
import type { readManifest } from '../manifest-io';
import type { ParsedManifest } from '../trigger-types';

/** Options of the manifest read at head. The refresh options steer the git mirror; the volume store reads its head from Postgres and ignores them. */
export type ConfigManifestReadOptions = NonNullable<Parameters<typeof readManifest>[1]>;
/** Options of the manifest read at a version. The refresh options steer the git mirror; the volume store ignores them. */
export type ConfigManifestAtOptions = NonNullable<Parameters<typeof readManifestFromRepo>[3]>;
/** The raw manifest file at a version: its text (imports merged, legacy converted), its blob id and the version it was read at. */
export type ConfigManifestFile = Awaited<ReturnType<typeof readManifestFromRepo>>;

/** Reads a project's config. Every method reads one consistent version. */
export interface ConfigSource {
  /**
   * The id of the newest version. Read files at this id for a consistent
   * view across several reads.
   * Git: the default-branch tip in this replica's mirror; it can lag the
   * remote by one mirror refresh interval, and a write through this API is
   * visible at once. Volume: the head id in Postgres. Throws when the store
   * has no version yet.
   */
  head(): Promise<ConfigVersionId>;

  /**
   * One file's text at `at` (default: head).
   * Both stores throw `RepoFileNotFoundError` when the file does not exist at
   * that version, and another error when the read itself failed.
   */
  readFile(path: string, opts?: { at?: ConfigVersionId }): Promise<string>;

  /**
   * Every file (no directories) at `at` (default: head), under `prefix` when
   * it is set, as repo-relative paths. An empty list when nothing is there.
   */
  readTree(opts?: { at?: ConfigVersionId; prefix?: string }): Promise<ProjectFileEntry[]>;

  /**
   * The parsed manifest at head, with imports resolved. Null when the config
   * has no manifest. A manifest that does not parse reads as the newest
   * earlier version that does, marked `fallback`; with none it throws
   * `ManifestSyntaxError`. A broken import throws `ManifestImportError`.
   * With `rethrowReadErrors`, a failed read throws instead of answering null,
   * so authorization never mistakes an unreadable store for a blank project.
   */
  readManifest(opts?: ConfigManifestReadOptions): Promise<ParsedManifest | null>;

  /**
   * The manifest file at version `at`: the winning candidate path, its text
   * with imports merged, its blob id, and `commit` (the version it was read
   * at). Null when no manifest exists at that version. A broken import throws
   * `ManifestImportError`. With `strictRef`, an unknown version throws.
   */
  readManifestAt(at: ConfigVersionId, opts?: ConfigManifestAtOptions): Promise<ConfigManifestFile>;
}

/** One version to save: the storage step under `applyConfigChange`. */
export interface ConfigWrite {
  /** Files to write, whole. */
  files: ConfigChangeFile[];
  /** Repo-relative paths to remove. */
  removes: string[];
  /**
   * The head the writer read. The write saves only when the head is still
   * this version, and answers `base_moved` otherwise. Omitted: the write
   * saves on whatever the head is.
   */
  base?: ConfigVersionId;
  author: ConfigAuthor;
  message: string;
}

/** `applied` with the new version, or `base_moved`: the head is no longer `base` and nothing was saved. */
export type ConfigWriteResult = Extract<ConfigChangeResult, { status: 'applied' }> | { status: 'base_moved' };

/**
 * Saves config. Permission checks, validation, the secret scan and holding a
 * change for a person live above this seam; the writer only stores.
 */
export interface ConfigWriter {
  /**
   * Save `files` and `removes` as ONE new version on `base`, with `author`
   * and `message`, or report `base_moved` and save nothing. Both stores make
   * the whole change visible at once or not at all. Any other failure throws.
   * Git: one commit on the default branch, pushed; `version.created_at` is
   * the API's clock when the push returned.
   */
  applyChange(write: ConfigWrite): Promise<ConfigWriteResult>;
}
