/**
 * The compiled config of a config volume version, served from Postgres
 * (`kortix.config_compiled`), and the last-valid rule (Config Volume Plan
 * P3.3).
 *
 * Config is read on every prompt and every connector call. A read here makes
 * no Platinum call (Platinum can answer `409 index_pending` for seconds after
 * a save): an explicit version costs one Postgres query, none on a memo hit;
 * a head read costs one query for the pointers, plus one for versions this
 * replica has not loaded.
 *
 * The row stores what a compile READ, never what it computed. A version of a
 * volume never changes, so its bytes are the one thing that cannot go stale.
 * `source` (a {@link CompileRecord}) holds every listing and every file one
 * compile asked for at that version. The compiled config is derived from it
 * by the code that runs when a replica loads the row: one function
 * (`compileFromReader`), run over a reader that calls Platinum and records
 * each read, or over a reader that answers from the record. A derive that
 * asks for something the record does not hold (a changed `manifest_path`, or
 * newer code that reads another file) is a record miss: the read answers
 * `uncompiled`, and the next compile reads what is missing and stores the
 * union. So a parser change, a schema change and a `manifest_path` change
 * each take effect on the next load, with no cache version to bump.
 *
 * The derive uses the functions the git read uses (`readManifestFromRepo` in
 * projects/git/files.ts): `manifestCandidatePaths`, `resolveManifestImports`,
 * `convertLegacyManifestAsync`, `parseManifestText`. Only the reader differs.
 *
 * The rule (the volume twin of `readLastGoodManifest` in
 * projects/manifest-io.ts): a version is valid when its manifest reads, that
 * is, the file (or the merged `imports:` document) parses and every import
 * resolves. Validation errors do not make a version invalid: a running
 * project applies the file without the broken part (`runtimeManifest`), as
 * on git. A head that is not valid serves the last valid version
 * (`config_volumes.last_valid_version_id`), marked `fallback` with the head's
 * issues. Two accepted differences from git:
 * - A version whose import does not resolve is not valid here, so it falls
 *   back too. Git throws `ManifestImportError` for it and falls back only on
 *   a syntax error; plan task P3.4 maps the issue code to the seam's contract.
 * - The pointer names the newest version that was valid when it was the
 *   head, not the newest valid version in the history.
 *
 * The pointer is a hint: a replica wrote it with the code it ran then. A head
 * read moves it to a head that derives valid (read repair, the same guarded
 * UPDATE). A head that is not valid with a pointer whose row is gone answers
 * `uncompiled` naming the pointer's version; a pointer whose version derives
 * not valid under the running code answers `invalid`; nothing searches
 * further back. The rule the caller keeps: the write path (plan task P4.1)
 * compiles a version before it publishes it as the head. A version compiled
 * after a newer one became the head never moves the pointer.
 *
 * A compile prunes, in the same transaction, the workspace's rows older than
 * 7 days that are neither the head nor the last valid version. A reader of a
 * pruned version gets `uncompiled` and compiles again.
 *
 * Nothing calls this in production yet: P3.4 reads through it (and compiles
 * on `uncompiled`), P4.1 compiles in the write path. It checks no flag.
 */
import {
  ManifestImportError,
  YAML_TEXT_MAX_CHARS,
  convertLegacyManifestAsync,
  hasManifestImports,
  isManifestSyntaxError,
  manifestCandidatePaths,
  parseLegacyToml,
  parseManifestText,
  resolveManifestImports,
  serializeManifestObject,
  type ManifestImportReader,
  type ResolvedManifest,
} from '@kortix/manifest-schema';
import { configCompiled, configVolumes } from '@kortix/db';
import { createHash } from 'node:crypto';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import type { ConfigManifestFile, ConfigManifestLegacy } from '../config-source/types';
import { RepoFileNotFoundError } from '../git/files';
import { normalizeTreePath } from '../git/mirror';
import { readConfigFileBytes, readConfigTree, type ConfigVolume } from './index';
import { moveLastValid } from './rows';

/** Why a version does not compile. */
export interface ConfigCompileIssue {
  /**
   * `manifest_syntax`: the manifest, or its merged document, is not YAML.
   * `manifest_import`: an import does not resolve. `file_too_large`: a file
   * the compile needs is over {@link CONFIG_FILE_MAX_BYTES}; it is not read.
   */
  code: 'manifest_syntax' | 'manifest_import' | 'file_too_large';
  /** The manifest path the read started from, or the file over the bound. */
  file: string;
  message: string;
  /** 1-indexed, when the parser names it. */
  line?: number;
  column?: number;
}

/**
 * One version, derived from its record.
 * - `manifest`, valid: the manifest file exactly as `ConfigSource.readManifestAt`
 *   answers it (`commit` is the version id, `sha` the sha256 of the root
 *   file's bytes); null when the version has no manifest (a blank project).
 * - `manifest`, not valid: the root file alone, unparsed (`content` equals
 *   `rootContent`, no `imports`), as the git read answers with
 *   `resolveImports: false` or for a file that does not parse, so an editor
 *   can show the broken text. Null when the root file was not read (over the
 *   size bound).
 */
export interface CompiledVersion {
  versionId: string;
  valid: boolean;
  /** Why the version does not compile; empty when valid. */
  issues: ConfigCompileIssue[];
  manifest: ConfigManifestFile | null;
}

/**
 * A read:
 * - `compiled`: the manifest to serve, of `versionId`. A head read that fell
 *   back sets `fallback`: the head (`brokenVersionId`) does not compile, and why.
 * - `invalid`: the version does not compile and no valid version stands in
 *   (git: `readManifest` throws the `ManifestSyntaxError`). `manifest` is the
 *   broken root file, as {@link CompiledVersion} gives it.
 * - `uncompiled`: no usable row for `versionId`. The caller compiles that
 *   version ({@link compileConfigVersion}) and reads again.
 */
export type CompiledConfigRead =
  | { status: 'compiled'; versionId: string; manifest: ConfigManifestFile | null; fallback: { brokenVersionId: string; issues: ConfigCompileIssue[] } | null }
  | { status: 'invalid'; versionId: string; issues: ConfigCompileIssue[]; manifest: ConfigManifestFile | null }
  | { status: 'uncompiled'; versionId: string };

/** The per-file bound of plan decision D4: a file over it is never buffered. */
export const CONFIG_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** How long a stored record outlives its last store, unless it is the head or the last valid version. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/* ─── The record ────────────────────────────────────────────────────────── */

/**
 * `config_compiled.source`: what one compile read at one version. It holds
 * no parsed manifest and no issues.
 * - `lists`: one entry per listing, keyed `d:<folder>` (the folder's own
 *   files) or `r:<folder>` (everything under it); `''` is the root. Each
 *   entry is `[path, size in bytes]`, sorted by path.
 * - `files`: path → `[text, sha256 of the bytes]`. The text is the bytes
 *   decoded as UTF-8 as `readConfigFile` decodes them (a leading byte order
 *   mark kept, invalid bytes replaced).
 * Example: `{"format":1,"lists":{"d:":[["kortix.yaml",61]]},"files":{"kortix.yaml":["default_agent: worker\n…","9f2c…"]}}`.
 */
export interface CompileRecord {
  format: 1;
  lists: Record<string, Array<[string, number]>>;
  files: Record<string, [string, string]>;
}

const emptyRecord = (): CompileRecord => ({ format: 1, lists: {}, files: {} });
const listKey = (folder: string, recursive: boolean) => `${recursive ? 'r' : 'd'}:${folder}`;

/** A read the record does not hold: the version needs a compile. */
class RecordMiss extends Error {
  constructor(readonly what: string) {
    super(`the compile record does not hold ${what}`);
  }
}

/** What the compile function reads a version through. */
interface VersionReader {
  /** The files of `folder` (`''` = root): its own, or everything under it. */
  list(folder: string, recursive: boolean): Promise<Array<[string, number]>>;
  /** One file a listing showed. */
  read(path: string): Promise<[string, string]>;
}

function recordReader(record: CompileRecord): VersionReader {
  return {
    async list(folder, recursive) {
      const hit = record.lists[listKey(folder, recursive)];
      if (!hit) throw new RecordMiss(`the listing of "${folder}"`);
      return hit;
    },
    async read(path) {
      const hit = record.files[path];
      if (!hit) throw new RecordMiss(`the file "${path}"`);
      return hit;
    },
  };
}

/**
 * A reader that answers from `known` first and reads the rest from Platinum
 * at `at`, adding each read to `known`. A version never changes, so a recorded
 * read is as good as a new one. Only Platinum's `path_not_found` is "absent":
 * a listing of a missing folder is empty; a file a listing showed that reads
 * as missing throws.
 */
function volumeReader(cv: ConfigVolume, at: string, known: CompileRecord): VersionReader {
  return {
    async list(folder, recursive) {
      const key = listKey(folder, recursive);
      const hit = known.lists[key];
      if (hit) return hit;
      const tree = await readConfigTree(cv, { at, prefix: folder, recursive });
      const entries = tree.map((f): [string, number] => [f.path, f.size ?? 0]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      known.lists[key] = entries;
      return entries;
    },
    async read(path) {
      const hit = known.files[path];
      if (hit) return hit;
      let bytes: Uint8Array;
      try {
        bytes = await readConfigFileBytes(cv, path, { at });
      } catch (err) {
        // The listing of this version showed the file: an answer of "absent" is a fault, not a fact.
        if (err instanceof RepoFileNotFoundError) throw new Error(`Platinum listed ${path} at ${at} but answered path_not_found when it was read`);
        throw err;
      }
      const file: [string, string] = [new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), createHash('sha256').update(bytes).digest('hex')];
      known.files[path] = file;
      return file;
    },
  };
}

/* ─── The compile function ──────────────────────────────────────────────── */

/** `kortix_version: 1` or `2` on its own line: the same test as `legacyVersionLine` of the git read (projects/git/files.ts). */
function legacyVersionLine(text: string): 1 | 2 | null {
  const match = /^kortix_version[ \t]*:[ \t]*['"]?([12])['"]?[ \t]*(?:#.*)?$/m.exec(text);
  return match ? (Number(match[1]) as 1 | 2) : null;
}

const isImportError = (err: unknown) => (err as { name?: unknown } | null)?.name === 'ManifestImportError';

/** A version that does not compile; `manifest` is the broken root file when it was read. */
class Invalid extends Error {
  constructor(readonly issue: ConfigCompileIssue) {
    super(issue.message);
  }
}

class TooLarge extends Error {
  constructor(readonly path: string, readonly size: number) {
    super(`${path} holds ${size.toLocaleString('en-US')} bytes, more than the ${CONFIG_FILE_MAX_BYTES.toLocaleString('en-US')} a config file may hold`);
  }
}

/** A syntax or import error becomes the version's issue; every other error (a read, a record miss) propagates. */
function asIssue(file: string, err: unknown): ConfigCompileIssue {
  if (err instanceof TooLarge) return { code: 'file_too_large', file: err.path, message: err.message };
  if (isManifestSyntaxError(err)) {
    const e = err as { message: string; line?: number; column?: number };
    return { code: 'manifest_syntax', file, message: e.message, ...(e.line !== undefined ? { line: e.line } : {}), ...(e.column !== undefined ? { column: e.column } : {}) };
  }
  if (isImportError(err)) return { code: 'manifest_import', file, message: (err as Error).message };
  throw err;
}

const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/**
 * Read a file a listing showed, within the size bound. `sizes` holds every
 * size the compile has listed.
 */
async function readListed(reader: VersionReader, sizes: Map<string, number>, path: string): Promise<[string, string]> {
  const size = sizes.get(path);
  if (size !== undefined && size > CONFIG_FILE_MAX_BYTES) throw new TooLarge(path, size);
  return reader.read(path);
}

async function listing(reader: VersionReader, sizes: Map<string, number>, folder: string, recursive: boolean): Promise<Array<[string, number]>> {
  const entries = await reader.list(folder, recursive);
  for (const [path, size] of entries) sizes.set(path, size);
  return entries;
}

/**
 * `ManifestImportReader` over a version: an import names a file or a folder.
 * The import's own folder is listed first (its files); a name it does not
 * hold is listed as a folder, recursively. A folder that is not there lists
 * as empty, and the resolver reports the import.
 */
function importReader(reader: VersionReader, sizes: Map<string, number>): ManifestImportReader {
  return {
    async list(path) {
      const name = path.replace(/\/+$/, '');
      const own = await listing(reader, sizes, parentOf(name), false);
      if (own.some(([p]) => p === name)) return [{ path: name, revision: null }];
      return (await listing(reader, sizes, name, true)).map(([p]) => ({ path: p, revision: null }));
    },
    async read(path) {
      return (await readListed(reader, sizes, path))[0];
    },
  };
}

/**
 * The compiled version, from `reader`. The same steps as
 * `readManifestFromRepo` and `readManifest` on git. Throws a read error or a
 * {@link RecordMiss}; a manifest that does not read is an invalid version.
 */
async function compileFromReader(reader: VersionReader, versionId: string, manifestPath: string | null): Promise<CompiledVersion> {
  const normalized = manifestCandidatePaths(manifestPath)
    .map((p) => normalizeTreePath(p))
    .filter((p): p is string => !!p);
  const none: CompiledVersion = { versionId, valid: true, issues: [], manifest: null };
  if (normalized.length === 0) return none;
  // A legacy `kortix.toml` is read only when no YAML manifest exists.
  const tomlPath = /\.ya?ml$/i.test(normalized[0]!) ? normalized[0]!.replace(/\.ya?ml$/i, '.toml') : null;
  const sizes = new Map<string, number>();
  // "No manifest" is a fact only when the folder's listing confirms it.
  const present = new Set((await listing(reader, sizes, parentOf(normalized[0]!), false)).map(([p]) => p));
  const winner = [...normalized, ...(tomlPath ? [tomlPath] : [])].find((p) => present.has(p));
  if (!winner) return none;
  let root: [string, string];
  try {
    root = await readListed(reader, sizes, winner);
  } catch (err) {
    if (err instanceof TooLarge) return { versionId, valid: false, issues: [asIssue(winner, err)], manifest: null };
    throw err;
  }
  const [text, sha] = root;
  const rootFile: ConfigManifestFile = { path: winner, content: text, sha, candidatePaths: normalized, commit: versionId, rootContent: text };
  try {
    const manifest = await resolveManifest(reader, sizes, rootFile, tomlPath);
    // What `readManifest` parses: a text that does not parse is the case `readLastGoodManifest` falls back on.
    parseManifestText(manifest.content);
    return { versionId, valid: true, issues: [], manifest };
  } catch (err) {
    return { versionId, valid: false, issues: [asIssue(winner, err)], manifest: rootFile };
  }
}

/** Imports and the legacy conversion, as `readManifestFromRepo` applies them. Throws a syntax or import error for a version that does not read. */
async function resolveManifest(reader: VersionReader, sizes: Map<string, number>, found: ConfigManifestFile, tomlPath: string | null): Promise<ConfigManifestFile> {
  const text = found.rootContent;
  const legacyFrom = found.path === tomlPath ? 1 : legacyVersionLine(text);
  let manifest = found;
  let imports: ResolvedManifest | undefined;
  // `imports` is a top-level key: a manifest without that line cannot use it.
  if (found.path !== tomlPath && /^imports\s*:/m.test(text)) {
    const rootRaw = parseManifestText(text);
    if (hasManifestImports(rootRaw)) {
      imports = await resolveManifestImports({ path: found.path, raw: rootRaw, revision: found.sha, text }, importReader(reader, sizes));
      const content = serializeManifestObject(imports.raw);
      if (content.length > YAML_TEXT_MAX_CHARS) {
        throw new ManifestImportError(`${found.path} with its imports merged holds more than ${YAML_TEXT_MAX_CHARS.toLocaleString('en-US')} characters, the most Kortix reads`);
      }
      manifest = { ...found, content, imports };
    }
  }
  if (legacyFrom) manifest = { ...manifest, ...(await convertLegacy(reader, sizes, manifest, legacyFrom, imports?.raw)) };
  return manifest;
}

/** The legacy conversion of the git read (`convertLegacyRead`), over the version's files. */
async function convertLegacy(
  reader: VersionReader,
  sizes: Map<string, number>,
  found: ConfigManifestFile,
  from: 1 | 2,
  merged?: Record<string, unknown>,
): Promise<{ content: string; legacy: ConfigManifestLegacy }> {
  let raw: Record<string, unknown>;
  try {
    raw = merged ?? (found.path.endsWith('.toml') ? parseLegacyToml(found.rootContent) : parseManifestText(found.rootContent));
  } catch (err) {
    const error = `${found.path}: ${err instanceof Error ? err.message : String(err)}`;
    return { content: '', legacy: { from, overlay: {}, dropped: [], deletes: [], error } };
  }
  const paths = (await listing(reader, sizes, '', true)).map(([p]) => p);
  const present = new Set(paths);
  const conversion = await convertLegacyManifestAsync(raw, from, found.path, paths, async (path) =>
    present.has(path) ? (await readListed(reader, sizes, path))[0] : null,
  );
  return {
    content: serializeManifestObject(conversion.raw),
    legacy: {
      from,
      overlay: conversion.overlay,
      dropped: conversion.dropped,
      deletes: conversion.changes.filter((change) => change.action === 'delete').map((change) => change.path),
    },
  };
}

/** Derive a version from its stored record; null on a record miss. */
async function deriveFromRecord(record: CompileRecord, versionId: string, manifestPath: string | null): Promise<CompiledVersion | null> {
  if (record.format !== 1) return null;
  try {
    return await compileFromReader(recordReader(record), versionId, manifestPath);
  } catch (err) {
    if (err instanceof RecordMiss) return null;
    throw err;
  }
}

/* ─── Memo ──────────────────────────────────────────────────────────────── */

const MEMO_DEFAULTS = { entries: 1_000, chars: 64 * 1024 * 1024 };
let memoBounds = { ...MEMO_DEFAULTS };

// replica-local: derived versions by `<projectId>:<versionId>:<manifestPath>`,
// least recently read first. A version never changes and the key holds what
// the derive depended on, so an entry never goes stale within one process
// (new code means a new process). Bounded by memoBounds (1,000 entries, 64 M
// JSON characters). Entries are frozen: a reader copies before it edits.
const memo = new Map<string, { row: CompiledVersion; chars: number }>();
let memoChars = 0;

const memoKey = (projectId: string, versionId: string, manifestPath: string | null) => `${projectId}:${versionId}:${manifestPath ?? ''}`;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function memoGet(key: string): CompiledVersion | null {
  const hit = memo.get(key);
  if (!hit) return null;
  // Least recently read leaves first: a hit moves to the end.
  memo.delete(key);
  memo.set(key, hit);
  return hit.row;
}

function memoSet(key: string, row: CompiledVersion): CompiledVersion {
  const frozen = deepFreeze(row);
  const chars = JSON.stringify(frozen).length;
  const old = memo.get(key);
  if (old) {
    memo.delete(key);
    memoChars -= old.chars;
  }
  // A row larger than the whole bound is served, never kept.
  if (chars > memoBounds.chars) return frozen;
  memo.set(key, { row: frozen, chars });
  memoChars += chars;
  while (memo.size > memoBounds.entries || memoChars > memoBounds.chars) {
    const [oldest, entry] = memo.entries().next().value!;
    memo.delete(oldest);
    memoChars -= entry.chars;
  }
  return frozen;
}

/** For tests: empty this replica's memo, optionally with other bounds. */
export function resetCompiledMemo(bounds: Partial<typeof MEMO_DEFAULTS> = {}): void {
  memo.clear();
  memoChars = 0;
  memoBounds = { ...MEMO_DEFAULTS, ...bounds };
}

/* ─── Rows ──────────────────────────────────────────────────────────────── */

/** The stored records of `versionIds`, in one query. */
async function loadRecords(projectId: string, versionIds: string[]): Promise<Map<string, CompileRecord>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .select({ versionId: configCompiled.versionId, source: configCompiled.source })
    .from(configCompiled)
    .where(and(eq(configCompiled.projectId, projectId), inArray(configCompiled.versionId, versionIds)));
  return new Map(rows.map((r) => [r.versionId, r.source as unknown as CompileRecord]));
}

/** The derived versions of `versionIds`: memo hits, then one query for the rest. A version with no row or a record miss is absent. */
async function loadVersions(projectId: string, versionIds: string[], manifestPath: string | null): Promise<Map<string, CompiledVersion>> {
  const out = new Map<string, CompiledVersion>();
  const missing: string[] = [];
  for (const id of new Set(versionIds)) {
    const hit = memoGet(memoKey(projectId, id, manifestPath));
    if (hit) out.set(id, hit);
    else missing.push(id);
  }
  for (const [id, record] of await loadRecords(projectId, missing)) {
    const row = await deriveFromRecord(record, id, manifestPath);
    if (row) out.set(id, memoSet(memoKey(projectId, id, manifestPath), row));
  }
  return out;
}

/**
 * Store the record (an upsert: a second compile of one version stores the
 * union it read) and prune the workspace's old rows, in one transaction. A
 * failure throws an error that carries the SQLSTATE and none of the record:
 * a database error's message holds every parameter, the manifest text with it.
 */
async function storeRecord(projectId: string, versionId: string, record: CompileRecord, now: Date): Promise<void> {
  const source = record as unknown as Record<string, unknown>;
  try {
    await db.transaction(async (tx) => {
      await tx
        .insert(configCompiled)
        .values({ projectId, versionId, source, createdAt: now })
        .onConflictDoUpdate({ target: [configCompiled.projectId, configCompiled.versionId], set: { source, createdAt: now } });
      const cutoff = new Date(now.getTime() - PRUNE_AFTER_MS);
      await tx.delete(configCompiled).where(
        and(
          eq(configCompiled.projectId, projectId),
          lt(configCompiled.createdAt, cutoff),
          sql`not exists (
            select 1 from ${configVolumes} v
             where v.project_id = ${projectId}
               and ${configCompiled.versionId} in (v.head_version_id, v.last_valid_version_id))`,
        ),
      );
    });
  } catch (err) {
    const sqlstate = errorSqlstate(err);
    throw Object.assign(new Error(`Storing the compile record of config version ${versionId} of project ${projectId} failed (SQLSTATE ${sqlstate ?? 'unknown'})`), {
      name: 'ConfigCompileStoreError',
      code: sqlstate,
    });
  }
}

/* ─── Compile ───────────────────────────────────────────────────────────── */

// replica-local: one in-flight compile per `<projectId>:<versionId>:<manifestPath>`:
// concurrent callers share it. An entry lives only while its compile runs, so
// the map holds at most one entry per compile in flight.
const inFlight = new Map<string, Promise<CompiledVersion>>();

/**
 * Compile version `versionId` of the workspace's config volume, store its
 * record, and answer the row derived from the stored record. `manifestPath`
 * is the workspace's `manifest_path` (pass the same value to
 * {@link readCompiledConfig}). `now` is the clock of the stored time and the
 * prune (tests pass one).
 *
 * - A version whose record derives with no miss is not read again.
 * - Concurrent compiles of one version on a replica share one compile; two
 *   replicas store one row (the upsert).
 * - A valid version moves the last-valid pointer when it is the head at the
 *   update; an invalid version never moves it.
 * - Each Platinum read is bounded by the volume module (a file read 5 min,
 *   a listing page 60 s, each plus up to ~7.75 s of `index_pending`
 *   retries); a deadline for the whole compile is the caller's (P3.4).
 *
 * Throws `ConfigVersionInvalidError` for a version the volume does not know,
 * and the read error when Platinum fails: nothing is stored then.
 */
export function compileConfigVersion(
  cv: ConfigVolume,
  versionId: string,
  opts: { manifestPath: string | null; now?: Date },
): Promise<CompiledVersion> {
  const projectId = cv.projectId;
  if (!projectId) return Promise.reject(new Error(`The config volume ${cv.volume.name} belongs to no workspace: a compile record is stored per workspace`));
  const key = memoKey(projectId, versionId, opts.manifestPath);
  const running = inFlight.get(key);
  if (running) return running;
  const compile = compileOnce(cv, projectId, versionId, opts.manifestPath, opts.now ?? new Date()).finally(() => inFlight.delete(key));
  inFlight.set(key, compile);
  return compile;
}

async function compileOnce(cv: ConfigVolume, projectId: string, versionId: string, manifestPath: string | null, now: Date): Promise<CompiledVersion> {
  let row = (await loadVersions(projectId, [versionId], manifestPath)).get(versionId);
  if (!row) {
    const stored = (await loadRecords(projectId, [versionId])).get(versionId);
    const record: CompileRecord = stored?.format === 1 ? stored : emptyRecord();
    // The compile reads what the stored record lacks; the record grows to the union.
    await compileFromReader(volumeReader(cv, versionId, record), versionId, manifestPath);
    await storeRecord(projectId, versionId, record, now);
    // Derived from the record as stored (a json round trip), exactly as every other replica derives it.
    const derived = await deriveFromRecord(JSON.parse(JSON.stringify(record)) as CompileRecord, versionId, manifestPath);
    if (!derived) throw new Error(`The compile record of config version ${versionId} does not answer its own compile`);
    row = memoSet(memoKey(projectId, versionId, manifestPath), derived);
  }
  if (row.valid) await moveLastValid(projectId, versionId);
  return row;
}

/* ─── Read ──────────────────────────────────────────────────────────────── */

/**
 * The compiled config of the workspace's config volume. No Platinum call.
 * `manifestPath` is the workspace's `manifest_path`, from the caller (so a
 * memo hit costs no query).
 *
 * - `at`: that version as stored (no fallback: an explicit version is what
 *   the caller asked for). One query, none on a memo hit.
 * - No `at`: the head (`config_volumes.head_version_id`). A valid head is
 *   served, and the last-valid pointer is moved to it when it names another
 *   version (read repair). A head that is not valid serves the last valid
 *   version with `fallback`; see the header for the cases. One query for the
 *   pointers, one for the versions this replica has not loaded.
 *
 * Null when the workspace has no config volume or the volume has no head.
 */
export async function readCompiledConfig(projectId: string, opts: { manifestPath: string | null; at?: string }): Promise<CompiledConfigRead | null> {
  const { manifestPath } = opts;
  if (opts.at !== undefined) {
    const row = (await loadVersions(projectId, [opts.at], manifestPath)).get(opts.at);
    if (!row) return { status: 'uncompiled', versionId: opts.at };
    return row.valid
      ? { status: 'compiled', versionId: row.versionId, manifest: row.manifest, fallback: null }
      : { status: 'invalid', versionId: row.versionId, issues: row.issues, manifest: row.manifest };
  }
  const [pointers] = await db
    .select({ head: configVolumes.headVersionId, lastValid: configVolumes.lastValidVersionId })
    .from(configVolumes)
    .where(eq(configVolumes.projectId, projectId))
    .limit(1);
  const head = pointers?.head;
  if (!head) return null;
  const lastValidId = pointers.lastValid && pointers.lastValid !== head ? pointers.lastValid : null;
  // The last valid version is loaded with the head: one query covers the fallback.
  const known = memoGet(memoKey(projectId, head, manifestPath));
  const rows = known?.valid ? new Map([[head, known]]) : await loadVersions(projectId, lastValidId ? [head, lastValidId] : [head], manifestPath);
  const headRow = rows.get(head);
  if (!headRow) return { status: 'uncompiled', versionId: head };
  if (headRow.valid) {
    if (pointers.lastValid !== head) await moveLastValid(projectId, head);
    return { status: 'compiled', versionId: head, manifest: headRow.manifest, fallback: null };
  }
  if (!lastValidId) return { status: 'invalid', versionId: head, issues: headRow.issues, manifest: headRow.manifest };
  const lastValid = rows.get(lastValidId);
  if (!lastValid) return { status: 'uncompiled', versionId: lastValidId };
  if (!lastValid.valid) return { status: 'invalid', versionId: head, issues: headRow.issues, manifest: headRow.manifest };
  return { status: 'compiled', versionId: lastValidId, manifest: lastValid.manifest, fallback: { brokenVersionId: head, issues: headRow.issues } };
}
