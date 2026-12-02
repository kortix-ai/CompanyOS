/**
 * The path index of config volumes (`kortix.config_version_paths`, Config
 * Volume Plan P3.3): which paths each version changed, who made it and why.
 * Postgres holds it because Platinum stores no author and no message in
 * production yet, and "the history of this file" must not walk Platinum's
 * versions.
 *
 * Rows are kept for the lifetime of the workspace and go with the project.
 * Nothing calls this in production yet: the write path (P4.1) records each
 * save. It checks no flag.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { configVersionPaths } from '@kortix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { ConfigPathInvalidError } from '../config-source/types';
import { normalizeTreePath } from '../git/mirror';
import { configAttribution } from './attribution';

/** One version that changed a path. */
export interface ConfigPathChange {
  versionId: string;
  path: string;
  author: ConfigAuthor;
  message: string;
  /** ISO 8601: the version's time, as the caller recorded it. */
  createdAt: string;
}

/** A page cursor: the last row of the previous page. */
export interface ConfigPathCursor {
  createdAt: string | Date;
  versionId: string;
}

/** The longest path the index keeps, in bytes (`config_version_paths_path_bytes_check`). */
export const CONFIG_PATH_MAX_BYTES = 1024;
/** Rows per INSERT: 8 parameters each, far below Postgres's 65,535. The largest config measured holds 1,717 files. */
const INSERT_CHUNK = 2_000;
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

/** A config path as the index keys it (`./agents//a.md` → `agents/a.md`); throws {@link ConfigPathInvalidError} for a path that names no file or is over {@link CONFIG_PATH_MAX_BYTES}. */
function indexPath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null || Buffer.byteLength(normalized, 'utf8') > CONFIG_PATH_MAX_BYTES) throw new ConfigPathInvalidError(path);
  return normalized;
}

/**
 * Record that version `versionId` changed `paths`, for `author` with
 * `message`, at `createdAt` (the version's time from Platinum: every row of
 * the version carries it). The author and the message are cleaned as the
 * save cleans them for Platinum (`configAttribution`): no control character,
 * no lone surrogate, Platinum's length limits; a `system` author keeps a null
 * id. Idempotent: a path already recorded for the version is kept as it is.
 * A version that changed no path stores no row. Throws
 * `ConfigPathInvalidError` before any write for a path that names no file or
 * is over 1,024 bytes.
 */
export async function recordVersionPaths(
  projectId: string,
  versionId: string,
  paths: string[],
  author: ConfigAuthor,
  message: string,
  createdAt: Date,
): Promise<void> {
  const unique = [...new Set(paths.map(indexPath))];
  if (unique.length === 0) return;
  const said = configAttribution(author, message);
  const values = {
    projectId,
    versionId,
    authorKind: said.on_behalf_of.kind,
    authorId: author.id === null ? null : said.on_behalf_of.id,
    authorLabel: said.on_behalf_of.label,
    message: said.message ?? '',
    createdAt,
  };
  await db.transaction(async (tx) => {
    for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
      await tx
        .insert(configVersionPaths)
        .values(unique.slice(i, i + INSERT_CHUNK).map((path) => ({ ...values, path })))
        .onConflictDoNothing({ target: [configVersionPaths.projectId, configVersionPaths.versionId, configVersionPaths.path] });
    }
  });
}

/**
 * The versions that changed `path`, newest first: `limit` of them (default
 * 50, at most 200; a value that is not a finite number throws), after the
 * cursor `before` (the last row of the previous page) when given. One query:
 * a backward scan of `idx_config_version_paths_path`.
 */
export async function listVersionsOfPath(
  projectId: string,
  path: string,
  opts: { limit?: number; before?: ConfigPathCursor } = {},
): Promise<ConfigPathChange[]> {
  const normalized = indexPath(path);
  if (opts.limit !== undefined && !Number.isFinite(opts.limit)) throw new RangeError(`limit must be a finite number, not ${String(opts.limit)}`);
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? LIST_DEFAULT)), LIST_MAX);
  const t = configVersionPaths;
  const before = opts.before;
  const older = before
    ? sql`(${t.createdAt}, ${t.versionId}) < (${new Date(before.createdAt).toISOString()}::timestamptz, ${before.versionId}::text)`
    : undefined;
  const rows = await db
    .select()
    .from(t)
    .where(and(eq(t.projectId, projectId), eq(t.path, normalized), older))
    .orderBy(desc(t.createdAt), desc(t.versionId))
    .limit(limit);
  return rows.map((row) => ({
    versionId: row.versionId,
    path: row.path,
    author: { kind: row.authorKind as ConfigAuthor['kind'], id: row.authorId, label: row.authorLabel },
    message: row.message,
    createdAt: row.createdAt.toISOString(),
  }));
}
