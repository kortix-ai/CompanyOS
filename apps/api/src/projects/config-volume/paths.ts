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
import { ConfigPathInvalidError } from '../config-source';
import { normalizeTreePath } from '../git/mirror';
import { ATTRIBUTION_LIMITS } from './attribution';

/** One version that changed a path. */
export interface ConfigPathChange {
  versionId: string;
  path: string;
  author: ConfigAuthor;
  message: string;
  /** ISO 8601: when the version was recorded. */
  createdAt: string;
}

/** Rows per INSERT: 8 parameters each, far below Postgres's 65,535. The largest config measured holds 1,717 files. */
const INSERT_CHUNK = 2_000;
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

/** A config path as the index keys it (`./agents//a.md` → `agents/a.md`); throws {@link ConfigPathInvalidError}. */
function indexPath(path: string): string {
  let normalized: string | null;
  try {
    normalized = normalizeTreePath(path);
  } catch {
    normalized = null;
  }
  if (normalized === null) throw new ConfigPathInvalidError(path);
  return normalized;
}

/** At most `max` code points: the limits Platinum stores, so a row stays small. */
const capped = (value: string, max: number) => {
  const points = [...value];
  return points.length <= max ? value : points.slice(0, max).join('');
};

/**
 * Record that version `versionId` changed `paths`, for `author` with
 * `message`. Idempotent: a path already recorded for the version is kept as
 * it is; every row of one version carries the `created_at` of its first
 * record. Throws `ConfigPathInvalidError` before any write for a path that
 * names no file.
 */
export async function recordVersionPaths(projectId: string, versionId: string, paths: string[], author: ConfigAuthor, message: string): Promise<void> {
  const unique = [...new Set(paths.map(indexPath))];
  if (unique.length === 0) return;
  const values = {
    projectId,
    versionId,
    authorKind: author.kind,
    authorId: author.id === null ? null : capped(author.id, ATTRIBUTION_LIMITS.id),
    authorLabel: capped(author.label, ATTRIBUTION_LIMITS.label),
    message: capped(message, ATTRIBUTION_LIMITS.message),
  };
  await db.transaction(async (tx) => {
    const [first] = await tx
      .select({ createdAt: configVersionPaths.createdAt })
      .from(configVersionPaths)
      .where(and(eq(configVersionPaths.projectId, projectId), eq(configVersionPaths.versionId, versionId)))
      .limit(1);
    const createdAt = first?.createdAt ?? new Date();
    for (let i = 0; i < unique.length; i += INSERT_CHUNK) {
      await tx
        .insert(configVersionPaths)
        .values(unique.slice(i, i + INSERT_CHUNK).map((path) => ({ ...values, path, createdAt })))
        .onConflictDoNothing({ target: [configVersionPaths.projectId, configVersionPaths.versionId, configVersionPaths.path] });
    }
  });
}

/**
 * The versions that changed `path`, newest first: `limit` of them (default
 * 50, at most 200), older than version `before` when given. A `before` that
 * the index does not hold answers an empty page. One query.
 */
export async function listVersionsOfPath(
  projectId: string,
  path: string,
  opts: { limit?: number; before?: string } = {},
): Promise<ConfigPathChange[]> {
  const normalized = indexPath(path);
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? LIST_DEFAULT)), LIST_MAX);
  const t = configVersionPaths;
  // A version's rows share one created_at: the cursor is (created_at, version_id) of any of them.
  const older = opts.before === undefined
    ? undefined
    : sql`(${t.createdAt}, ${t.versionId}) < (
        select c.created_at, c.version_id from ${t} c
         where c.project_id = ${projectId} and c.version_id = ${opts.before}::text
         limit 1)`;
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
