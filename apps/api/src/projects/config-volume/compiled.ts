/**
 * The compiled config of a config volume version, cached in Postgres
 * (`kortix.config_compiled`), and the last-valid rule (Config Volume Plan
 * P3.3).
 *
 * Config is read on every prompt and every connector call. A read here costs
 * no Platinum call: an explicit version is one Postgres query, or none on a
 * memo hit; a head read is one query for the head, plus one for a version this
 * replica has not read yet. Platinum can answer `409 index_pending` for
 * seconds after a save, so only {@link compileConfigVersion} reads it.
 *
 * Compile reads the manifest and its imports from the volume at one explicit
 * version, with the functions the git read uses (`readManifestFromRepo` in
 * projects/git/files.ts): `manifestCandidatePaths`, `resolveManifestImports`,
 * `convertLegacyManifestAsync`, `parseManifestText`, `validateManifest`. Only
 * the file reader differs.
 *
 * The rule (the volume twin of `readLastGoodManifest` in
 * projects/manifest-io.ts): a version is valid when its manifest reads, that
 * is, the file (or the merged `imports:` document) parses and every import
 * resolves. Validation errors do not make a version invalid: a running project
 * applies the file without the broken part (`runtimeManifest`), as on git;
 * they ride in `compiled.verdict`. A head that is not valid keeps serving the
 * last valid version (`config_volumes.last_valid_version_id`), marked
 * `fallback` with the head's issues. The pointer moves only to a version that
 * is the head when it compiles valid, so it never moves back and never names
 * an invalid version.
 *
 * Nothing calls this in production yet: P3.4 reads through it (and compiles
 * on `uncompiled`), P4.1 compiles in the write path. It checks no flag.
 */
import {
  YAML_TEXT_MAX_CHARS,
  convertLegacyManifestAsync,
  hasManifestImports,
  isManifestSyntaxError,
  manifestCandidatePaths,
  parseLegacyToml,
  parseManifestText,
  resolveManifestImports,
  serializeManifestObject,
  validateManifest,
  type ManifestImportReader,
  type ManifestIssue,
  type ResolvedManifest,
} from '@kortix/manifest-schema';
import { configCompiled, configVolumes } from '@kortix/db';
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { projectsView } from '../../workspaces/rows';
import type { ConfigManifestFile, ConfigManifestLegacy } from '../config-source';
import { RepoFileNotFoundError } from '../git/files';
import { normalizeTreePath } from '../git/mirror';
import type { ProjectFileEntry } from '../git/types';
import { readConfigFileBytes, readConfigTree, type ConfigVolume } from './index';

/** Why a version does not compile. */
export interface ConfigCompileIssue {
  /** `manifest_syntax`: the manifest, or its merged document, is not YAML. `manifest_import`: an import does not resolve. */
  code: 'manifest_syntax' | 'manifest_import';
  /** The manifest path the read started from. */
  file: string;
  message: string;
  /** 1-indexed, when the parser names it. */
  line?: number;
  column?: number;
}

/**
 * What `kortix.config_compiled.compiled` holds for a valid version: what a
 * hot-path reader needs with no Platinum call.
 * - `manifest`: the manifest file at the version, exactly what
 *   `ConfigSource.readManifestAt` answers (`commit` is the version id, `sha`
 *   the sha256 of the root file's bytes); null when the version has no
 *   manifest (a blank project).
 * - `verdict`: `validateManifest` on what a running project applies (the root
 *   text, or the merged document with imports or a legacy conversion), as
 *   `runtimeManifest` validates it; null with no manifest.
 */
export interface CompiledConfig {
  format: 1;
  manifest: ConfigManifestFile | null;
  verdict: { valid: boolean; issues: ManifestIssue[] } | null;
}

/** One version's row. */
export interface CompiledVersion {
  versionId: string;
  valid: boolean;
  /** Null when `valid` is false. */
  compiled: CompiledConfig | null;
  /** Why the version does not compile; empty when valid. */
  issues: ConfigCompileIssue[];
}

/**
 * A read:
 * - `compiled`: the config to serve, of `versionId`. A head read that fell
 *   back sets `fallback`: the head (`brokenVersionId`) does not compile, and why.
 * - `invalid`: the version does not compile and no valid version can stand in
 *   (git: `readManifest` throws the `ManifestSyntaxError`).
 * - `uncompiled`: no row for `versionId` yet. The caller compiles it
 *   ({@link compileConfigVersion}) and reads again.
 */
export type CompiledConfigRead =
  | { status: 'compiled'; versionId: string; compiled: CompiledConfig; fallback: { brokenVersionId: string; issues: ConfigCompileIssue[] } | null }
  | { status: 'invalid'; versionId: string; issues: ConfigCompileIssue[] }
  | { status: 'uncompiled'; versionId: string };

/* ─── Memo ──────────────────────────────────────────────────────────────── */

/** Most versions the memo keeps, and the most JSON characters they hold together. */
const MEMO_MAX_ENTRIES = 1_000;
const MEMO_MAX_CHARS = 64 * 1024 * 1024;

// replica-local: compiled rows by `<projectId>:<versionId>`, least recently
// read first. A version never changes, so an entry never goes stale. Bounded
// by MEMO_MAX_ENTRIES and MEMO_MAX_CHARS. Rows are frozen: a reader copies
// before it edits.
const memo = new Map<string, { row: CompiledVersion; chars: number }>();
let memoChars = 0;

const memoKey = (projectId: string, versionId: string) => `${projectId}:${versionId}`;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function memoGet(projectId: string, versionId: string): CompiledVersion | null {
  const key = memoKey(projectId, versionId);
  const hit = memo.get(key);
  if (!hit) return null;
  memo.delete(key);
  memo.set(key, hit);
  return hit.row;
}

function memoSet(projectId: string, row: CompiledVersion): CompiledVersion {
  const key = memoKey(projectId, row.versionId);
  const chars = JSON.stringify(row).length;
  const old = memo.get(key);
  if (old) {
    memo.delete(key);
    memoChars -= old.chars;
  }
  // A row larger than the whole bound is served, never kept.
  if (chars > MEMO_MAX_CHARS) return row;
  memo.set(key, { row: deepFreeze(row), chars });
  memoChars += chars;
  while (memo.size > MEMO_MAX_ENTRIES || memoChars > MEMO_MAX_CHARS) {
    const [oldest, entry] = memo.entries().next().value!;
    memo.delete(oldest);
    memoChars -= entry.chars;
  }
  return row;
}

/** For tests: empty this replica's memo. */
export function resetCompiledMemo(): void {
  memo.clear();
  memoChars = 0;
}

/* ─── Rows ──────────────────────────────────────────────────────────────── */

/** `compiled` as stored: `rootContent` is left out when it equals `content` (no imports, no legacy conversion). */
type StoredCompiled = Omit<CompiledConfig, 'manifest'> & { manifest: (Omit<ConfigManifestFile, 'rootContent'> & { rootContent?: string }) | null };

function toStored(compiled: CompiledConfig): StoredCompiled {
  if (!compiled.manifest || compiled.manifest.rootContent !== compiled.manifest.content) return compiled;
  const { rootContent: _same, ...manifest } = compiled.manifest;
  return { ...compiled, manifest };
}

function fromStored(stored: StoredCompiled): CompiledConfig {
  if (!stored.manifest) return { ...stored, manifest: null };
  return { ...stored, manifest: { ...stored.manifest, rootContent: stored.manifest.rootContent ?? stored.manifest.content } };
}

function rowOf(row: typeof configCompiled.$inferSelect): CompiledVersion {
  return {
    versionId: row.versionId,
    valid: row.valid,
    compiled: row.compiled ? fromStored(row.compiled as unknown as StoredCompiled) : null,
    issues: row.issues as unknown as ConfigCompileIssue[],
  };
}

/** The rows of `versionIds` this replica has not memoized, in one query; memoizes them. */
async function loadRows(projectId: string, versionIds: string[]): Promise<Map<string, CompiledVersion>> {
  const out = new Map<string, CompiledVersion>();
  const missing: string[] = [];
  for (const id of new Set(versionIds)) {
    const hit = memoGet(projectId, id);
    if (hit) out.set(id, hit);
    else missing.push(id);
  }
  if (missing.length === 0) return out;
  const rows = await db
    .select()
    .from(configCompiled)
    .where(and(eq(configCompiled.projectId, projectId), inArray(configCompiled.versionId, missing)));
  for (const row of rows) out.set(row.versionId, memoSet(projectId, rowOf(row)));
  return out;
}

/** Move the last-valid pointer to `versionId` while it is the head. False when it is not the head, or already there. */
async function moveLastValid(projectId: string, versionId: string): Promise<boolean> {
  const moved = await db
    .update(configVolumes)
    .set({ lastValidVersionId: versionId })
    .where(
      and(
        eq(configVolumes.projectId, projectId),
        eq(configVolumes.headVersionId, versionId),
        sql`${configVolumes.lastValidVersionId} is distinct from ${versionId}::text`,
      ),
    )
    .returning({ projectId: configVolumes.projectId });
  return moved.length > 0;
}

/* ─── Compile ───────────────────────────────────────────────────────────── */

/** `kortix_version: 1` or `2` on its own line: the same test as `legacyVersionLine` of the git read (projects/git/files.ts). */
function legacyVersionLine(text: string): 1 | 2 | null {
  const match = /^kortix_version[ \t]*:[ \t]*['"]?([12])['"]?[ \t]*(?:#.*)?$/m.exec(text);
  return match ? (Number(match[1]) as 1 | 2) : null;
}

const isImportError = (err: unknown) => (err as { name?: unknown } | null)?.name === 'ManifestImportError';

class Invalid extends Error {
  constructor(readonly issue: ConfigCompileIssue) {
    super(issue.message);
  }
}

function syntaxIssue(file: string, err: unknown): ConfigCompileIssue {
  const e = err as { message: string; line?: number; column?: number };
  return { code: 'manifest_syntax', file, message: e.message, ...(e.line !== undefined ? { line: e.line } : {}), ...(e.column !== undefined ? { column: e.column } : {}) };
}

/** Read errors propagate; a syntax or import error becomes the version's issue. */
function asIssue(file: string, err: unknown): ConfigCompileIssue {
  if (isManifestSyntaxError(err)) return syntaxIssue(file, err);
  if (isImportError(err)) return { code: 'manifest_import', file, message: (err as Error).message };
  throw err;
}

/**
 * The manifest file at `at`, as `readManifestFromRepo` builds it from git,
 * from the volume. Null when no candidate exists. Throws {@link Invalid} for a
 * version that does not read.
 */
async function readManifestFile(cv: ConfigVolume, at: string, candidatePaths: string[]): Promise<ConfigManifestFile | null> {
  const normalized = candidatePaths.map((p) => normalizeTreePath(p)).filter((p): p is string => !!p);
  if (normalized.length === 0) return null;
  // A legacy `kortix.toml` is read only when no YAML manifest exists.
  const tomlPath = /\.ya?ml$/i.test(normalized[0]!) ? normalized[0]!.replace(/\.ya?ml$/i, '.toml') : null;
  let winner: string | null = null;
  let bytes: Uint8Array | null = null;
  for (const path of tomlPath ? [...normalized, tomlPath] : normalized) {
    try {
      bytes = await readConfigFileBytes(cv, path, { at });
      winner = path;
      break;
    } catch (err) {
      if (!(err instanceof RepoFileNotFoundError)) throw err;
    }
  }
  if (!winner || !bytes) return null;
  // As `readConfigFile`: a leading byte order mark stays in the text.
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  let tree: Promise<ProjectFileEntry[]> | undefined;
  const files = () => (tree ??= readConfigTree(cv, { at }));
  let found: ConfigManifestFile = {
    path: winner,
    content: text,
    sha: createHash('sha256').update(bytes).digest('hex'),
    candidatePaths: normalized,
    commit: at,
    rootContent: text,
  };
  const legacyFrom = winner === tomlPath ? 1 : legacyVersionLine(text);
  let imports: ResolvedManifest | undefined;
  // `imports` is a top-level key: a manifest without that line cannot use it.
  if (winner !== tomlPath && /^imports\s*:/m.test(text)) {
    let rootRaw: Record<string, unknown>;
    try {
      rootRaw = parseManifestText(text);
    } catch (err) {
      throw new Invalid(asIssue(winner, err));
    }
    if (hasManifestImports(rootRaw)) {
      try {
        imports = await resolveManifestImports({ path: winner, raw: rootRaw, revision: found.sha, text }, volumeImportReader(cv, at, files));
      } catch (err) {
        throw new Invalid(asIssue(winner, err));
      }
      const content = serializeManifestObject(imports.raw);
      if (content.length > YAML_TEXT_MAX_CHARS) {
        throw new Invalid({
          code: 'manifest_import',
          file: winner,
          message: `${winner} with its imports merged holds more than ${YAML_TEXT_MAX_CHARS.toLocaleString('en-US')} characters, the most Kortix reads`,
        });
      }
      found = { ...found, content, imports };
    }
  }
  if (legacyFrom) found = { ...found, ...(await convertLegacy(cv, at, found, legacyFrom, files, imports?.raw)) };
  return found;
}

/** `ManifestImportReader` over the volume at one version: `list` filters the version's tree, `read` reads one file. */
function volumeImportReader(cv: ConfigVolume, at: string, files: () => Promise<ProjectFileEntry[]>): ManifestImportReader {
  return {
    async list(path) {
      const under = `${path.replace(/\/+$/, '')}/`;
      return (await files()).filter((f) => f.path === path || f.path.startsWith(under)).map((f) => ({ path: f.path, revision: null }));
    },
    async read(path) {
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readConfigFileBytes(cv, path, { at }));
    },
  };
}

/** The legacy conversion of the git read (`convertLegacyRead`), over the volume's files at `at`. */
async function convertLegacy(
  cv: ConfigVolume,
  at: string,
  found: ConfigManifestFile,
  from: 1 | 2,
  files: () => Promise<ProjectFileEntry[]>,
  merged?: Record<string, unknown>,
): Promise<{ content: string; legacy: ConfigManifestLegacy }> {
  let raw: Record<string, unknown>;
  try {
    raw = merged ?? (found.path.endsWith('.toml') ? parseLegacyToml(found.rootContent) : parseManifestText(found.rootContent));
  } catch (err) {
    const error = `${found.path}: ${err instanceof Error ? err.message : String(err)}`;
    return { content: '', legacy: { from, overlay: {}, dropped: [], deletes: [], error } };
  }
  const paths = (await files()).map((f) => f.path);
  const present = new Set(paths);
  const conversion = await convertLegacyManifestAsync(raw, from, found.path, paths, async (path) => {
    if (!present.has(path)) return null;
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await readConfigFileBytes(cv, path, { at }));
  });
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

/** Compile one version from the volume: reads Platinum, writes nothing. */
async function compileFromVolume(cv: ConfigVolume, versionId: string, manifestPath: string | null): Promise<CompiledVersion> {
  let manifest: ConfigManifestFile | null;
  try {
    manifest = await readManifestFile(cv, versionId, manifestCandidatePaths(manifestPath));
  } catch (err) {
    if (err instanceof Invalid) return { versionId, valid: false, compiled: null, issues: [err.issue] };
    throw err;
  }
  if (!manifest) return { versionId, valid: true, compiled: { format: 1, manifest: null, verdict: null }, issues: [] };
  // What `readManifest` parses: a text that does not parse is the case `readLastGoodManifest` falls back on.
  let applied: Record<string, unknown>;
  try {
    applied = parseManifestText(manifest.content);
  } catch (err) {
    return { versionId, valid: false, compiled: null, issues: [asIssue(manifest.path, err)] };
  }
  // As `runtimeManifest`: the root text carries line numbers; a merged document and a converted legacy file have none.
  const { valid, issues } = validateManifest(!manifest.imports && !manifest.legacy ? manifest.rootContent : applied);
  return { versionId, valid: true, compiled: { format: 1, manifest, verdict: { valid, issues } }, issues: [] };
}

/**
 * Compile version `versionId` of the workspace's config volume and store its
 * row; answers the row. Idempotent: a version that has a row is not read
 * again, and two replicas that compile one version at once store one row
 * (the first insert wins; both compile the same bytes).
 *
 * A valid version moves the last-valid pointer when it is the head
 * (`config_volumes.head_version_id`) at the update; any other version leaves
 * the pointer. An invalid version stores its issues and never moves it.
 *
 * Throws `ConfigVersionInvalidError` for a version the volume does not know,
 * and the read error when Platinum fails: nothing is stored then.
 */
export async function compileConfigVersion(cv: ConfigVolume, versionId: string): Promise<CompiledVersion> {
  const projectId = cv.projectId;
  if (!projectId) throw new Error(`The config volume ${cv.volume.name} belongs to no workspace: a compiled config is stored per workspace`);
  let row = (await loadRows(projectId, [versionId])).get(versionId);
  if (!row) {
    const [project] = await db.select({ manifestPath: projectsView.manifestPath }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
    if (!project) throw new Error(`project ${projectId} not found`);
    const compiled = await compileFromVolume(cv, versionId, project.manifestPath);
    await db
      .insert(configCompiled)
      .values({
        projectId,
        versionId,
        valid: compiled.valid,
        compiled: compiled.compiled ? (toStored(compiled.compiled) as unknown as Record<string, unknown>) : null,
        issues: compiled.issues as unknown as Array<Record<string, unknown>>,
      })
      .onConflictDoNothing({ target: [configCompiled.projectId, configCompiled.versionId] });
    row = memoSet(projectId, compiled);
  }
  if (row.valid) await moveLastValid(projectId, versionId);
  return row;
}

/* ─── Read ──────────────────────────────────────────────────────────────── */

/**
 * The compiled config of the workspace's config volume. No Platinum call.
 *
 * - `at`: that version's row as stored (no fallback: an explicit version is
 *   what the caller asked for). One query, none on a memo hit.
 * - No `at`: the head (`config_volumes.head_version_id`). A valid head is
 *   served. A head that is not valid serves the last valid version with
 *   `fallback` naming the head and its issues; with no last valid version it
 *   answers `invalid`. One query for the head pointers, one more for the
 *   rows this replica has not read yet.
 *
 * Null when the workspace has no config volume or the volume has no head.
 */
export async function readCompiledConfig(projectId: string, opts: { at?: string } = {}): Promise<CompiledConfigRead | null> {
  if (opts.at !== undefined) {
    const row = (await loadRows(projectId, [opts.at])).get(opts.at);
    if (!row) return { status: 'uncompiled', versionId: opts.at };
    return row.valid ? { status: 'compiled', versionId: row.versionId, compiled: row.compiled!, fallback: null } : { status: 'invalid', versionId: row.versionId, issues: row.issues };
  }
  const [pointers] = await db
    .select({ head: configVolumes.headVersionId, lastValid: configVolumes.lastValidVersionId })
    .from(configVolumes)
    .where(eq(configVolumes.projectId, projectId))
    .limit(1);
  const head = pointers?.head;
  if (!head) return null;
  // The last valid row is fetched with the head's: one query covers the fallback.
  const known = memoGet(projectId, head);
  const rows = known?.valid ? new Map([[head, known]]) : await loadRows(projectId, pointers.lastValid ? [head, pointers.lastValid] : [head]);
  const headRow = rows.get(head);
  if (!headRow) return { status: 'uncompiled', versionId: head };
  if (headRow.valid) return { status: 'compiled', versionId: head, compiled: headRow.compiled!, fallback: null };
  const lastValid = pointers.lastValid && pointers.lastValid !== head ? rows.get(pointers.lastValid) : undefined;
  if (!lastValid?.valid) return { status: 'invalid', versionId: head, issues: headRow.issues };
  return { status: 'compiled', versionId: lastValid.versionId, compiled: lastValid.compiled!, fallback: { brokenVersionId: head, issues: headRow.issues } };
}
