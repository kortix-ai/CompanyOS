/**
 * The git export of config volumes (Config Volume Plan P7.1): every version
 * of a workspace's config volume becomes one commit in its git repository,
 * with the version's author and message. Git turns into an optional one-way
 * export: a workspace that turns `config_volume` off again finds its latest
 * config there.
 *
 * Which projects: flag `config_volume` on, a servable volume head, a git
 * remote, and a project that is not archived. Target: a managed
 * repository's default branch; the account's own repository's branch
 * `kortix`, created from the default branch, or as a root commit when the
 * default branch is missing (an empty repository included). One commit per version, oldest unexported
 * first, at most {@link VERSIONS_PER_PROJECT} per project per tick, pushed
 * together with one lease on the tip read.
 *
 * What a commit holds: the version's config files as exact bytes, and the
 * removal of paths the version no longer holds. A version whose parent is
 * the last exported version, on a branch whose config nobody changed since
 * that export, writes only the paths the volume says it changed. Platinum's
 * diff names every changed entry, and a folder as an entry of its own (a
 * new or removed folder, one whose mode changed, a file that became a
 * folder). A changed path the version no longer holds (`path_not_found`, or
 * `not_a_directory`: a parent folder of the path is a file now) removes the
 * file there, or every file under it (a removed folder). A
 * changed path that is a folder at the version (`not_a_file`) removes at
 * most a file at exactly that path (a file that became a folder), never a
 * file under it. Any other version (the first export, a gap, a branch whose
 * config a push changed after the last export) writes every file it holds
 * and removes a path only when the parent commit holds it, the version does
 * not, and the path index (`config_version_paths`, which the import fills
 * with every path it saves) names it for this version or an earlier one. So
 * that removal needs the volume's path index, never the workspace's
 * `manifest_path`, and a config file on the branch that the volume never
 * held (a person's own file) stays, unless it is under a folder the volume
 * removed. App source and memory (`isContentPath`) are never written or
 * removed, also under a removed folder.
 *
 * A path of the version that git cannot keep (`isExportablePath`: `..`,
 * `.git` and its NTFS and HFS+ aliases) is left out before it is read: never
 * written, and never removed while the version holds it. The rest of the
 * version is exported; a check of each built tree counts a write git did not
 * keep. The run is `ok` with `path_skipped` while the newest exported version
 * holds such a path: the code describes the head, not one run. From a write
 * git dropped, the code describes only that run (the log names how many,
 * never which): a later run counts again. A whole tree counts its own
 * paths. A version exported from its changed paths keeps its parent's count
 * while its diff names no such path. A run starts from 0 when the row is
 * `ok` without the code and names the commit that is still the branch's
 * last export; a new branch or repository counts again. When none of these
 * gives the count, one listing of the newest exported version counts it,
 * before the push, and only of a version the volume lists. The count only
 * feeds the status: when it stays unknown (the listing fails, or the volume
 * does not list the version), the push goes on and the row keeps its code.
 * A row left without the code then names no commit, so the next run counts
 * again. A failed listing logs the error's name.
 *
 * What was exported is read from git itself: the newest commit on the
 * branch's first-parent line, by the export's author, with a
 * `Kortix-Config-Version` trailer. A trailer naming a version the volume does
 * not list (the newest 200) exports the head alone, as one whole tree, or
 * nothing when the volume holds only its creation commit.
 * `kortix.config_git_exports` is the status and the schedule, so a lost row
 * never exports a version twice.
 *
 * The default branch's workspace validator: a parent manifest that declares
 * `config_validator`, or a version whose manifest declares one, pushes
 * nothing (`failed`, `validator_present`) until a new head lands. Every file
 * a reader could take as the manifest counts: the `manifest_path` candidates
 * and the root `kortix.yaml` / `kortix.yml`. A file that does not parse and
 * names `config_validator` anywhere in its text pushes nothing too (`failed`,
 * `manifest_unreadable`): the export cannot tell whether it declares one. A
 * manifest read that fails for any other reason than a missing file fails
 * the run (`git_failed`). A person's reviewed git change owns that policy;
 * the export cannot run the validator.
 * The own repository's `kortix` branch is not checked.
 *
 * Schedule: never-seen projects first, then the one whose next attempt (or,
 * with none, last look) is oldest; every look writes the row, so a project
 * the job just looked at goes to the back. A failed run waits 1, 2, 4, …
 * minutes, at most 60, and turns `failed` after 24 h of failures; a new
 * volume head retries a failed project. A tip that moved under the push is
 * tried again at the next tick. A skip (`flag_off`, `no_head`, `no_remote`,
 * `archived`) is looked at again after 10, 20, 40, then every 60 minutes;
 * no head or flag change shortens that. A run that throws writes a failure
 * row with its backoff. One project's failure never stops another's.
 */
import type { ConfigAuthor } from '@kortix/api-contract';
import { configGitExports, configVolumes } from '@kortix/db';
import { and, asc, eq, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { DriveStorageError, listVolumeCommits, volumeCommitChangedPaths, type VolumeCommit } from '../../drives/volumes';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorSqlstate } from '../../shared/error-cause';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { projectsView } from '../../workspaces/rows';
import { isConfigPath, isContentPath } from '../config-source/config-paths';
import { configVolumeFlag } from '../config-source';
import { gitAuthorName, gitManifestValidator, type ManifestValidator } from '../config-source/git';
import { servableVolumeHead } from '../config-source/volume';
import { authorKindOf, findConfigVolume, readConfigFileBytes, readConfigTree, statConfigFileMode, type ConfigVolume } from '../config-volume';
import { indexedPaths, versionRecords, type ConfigPathChange } from '../config-volume/paths';
import { RepoFileNotFoundError } from '../git/files';
import type { GitBackedProject } from '../git/types';
import { getProjectGitConnection, getProjectGitRemote, withProjectGitAuth } from '../lib/git';
import type { ProjectRow } from '../lib/serializers';
import {
  CONFIG_VERSION_TRAILER,
  ConfigExportError,
  buildExportCommit,
  changedPathsBetween,
  filesUnder,
  isExportablePath,
  openExportTarget,
  pushExport,
  treePaths,
  type ConfigExportErrorCode,
  type ExportFile,
  type ExportTarget,
} from './writer';

/** Projects one tick looks at, at most. */
export const PROJECTS_PER_TICK = 10;
/** Projects exported at once within a tick. */
const PROJECT_CONCURRENCY = 2;
/** Versions one project exports per tick, at most. */
export const VERSIONS_PER_PROJECT = 20;
/** Volume files read at once for one version. */
const FILE_CONCURRENCY = 4;
/** The version walk back to the last exported version: pages of 50, newest first, at most 4 pages (200 versions). */
const WALK_PAGE = 50;
const WALK_PAGES = 4;
/** The branch an account's own repository receives the export on. */
export const OWN_REPO_BRANCH = 'kortix';

const MINUTE_MS = 60_000;
/** The first wait after a skip; it doubles per skip in a row up to the cap. */
const SKIP_FIRST_MINUTES = 10;
/** The longest wait between two retries, or two looks at a skipped project. */
const BACKOFF_CAP_MINUTES = 60;
/** Failing this long turns the status `failed`. */
const FAILED_AFTER_MS = 24 * 60 * MINUTE_MS;

export type ConfigExportStatus = 'ok' | 'retrying' | 'failed' | 'skipped';
export type ConfigExportSkip = 'flag_off' | 'no_head' | 'no_remote' | 'archived';
/** The code of an `ok` run whose newest exported version holds a path git cannot keep, or whose write git dropped (the log names how many, never which). */
export const PATH_SKIPPED = 'path_skipped';

/** The wait after the `attempt`-th failure in a row: 1, 2, 4, … minutes, at most 60. */
export function backoffMs(attempt: number): number {
  return Math.min(2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MINUTES) * MINUTE_MS;
}

/** The wait after the `skip`-th skip in a row: 10, 20, 40, then 60 minutes. */
export function skipWaitMs(skip: number): number {
  return Math.min(SKIP_FIRST_MINUTES * 2 ** Math.max(0, skip - 1), BACKOFF_CAP_MINUTES) * MINUTE_MS;
}

/** How long a project has been failing at its `attempts`-th failure in a row: the waits before it. */
export function failingForMs(attempts: number): number {
  let total = 0;
  for (let attempt = 1; attempt < attempts; attempt++) total += backoffMs(attempt);
  return total;
}

interface Candidate {
  projectId: string;
  head: string;
  /** The row's status before this look; null for a project never looked at. */
  status: ConfigExportStatus | null;
  attempts: number;
  /** The row's code before this look. */
  lastErrorCode: string | null;
  /** The commit the row names as git's last export; null when it names none. */
  lastCommitSha: string | null;
}

/**
 * The projects with a volume head the export has not covered, whose next
 * attempt has come; a `failed` one only when its head moved since it failed;
 * never an archived project. One query, at most `limit` rows: never-seen
 * projects first, then the oldest `COALESCE(next_attempt_at, updated_at)`.
 */
async function selectCandidates(now: Date, limit: number): Promise<Candidate[]> {
  const e = configGitExports;
  const v = configVolumes;
  const p = projectsView;
  const rows = await db
    .select({ projectId: v.projectId, head: v.headVersionId, status: e.status, attempts: e.attempts, lastErrorCode: e.lastErrorCode, lastCommitSha: e.lastCommitSha })
    .from(v)
    .innerJoin(p, eq(p.projectId, v.projectId))
    .leftJoin(e, eq(e.projectId, v.projectId))
    .where(
      and(
        ne(p.status, 'archived'),
        isNotNull(v.headVersionId),
        sql`${v.headVersionId} IS DISTINCT FROM ${e.lastVersionId}`,
        or(isNull(e.nextAttemptAt), lte(e.nextAttemptAt, now)),
        sql`(${e.status} IS DISTINCT FROM 'failed' OR ${v.headVersionId} IS DISTINCT FROM ${e.failedHeadVersionId})`,
      ),
    )
    .orderBy(sql`(${e.projectId} IS NOT NULL) ASC`, sql`COALESCE(${e.nextAttemptAt}, ${e.updatedAt}) ASC`, asc(v.projectId))
    .limit(limit);
  return rows.map((row) => ({
    projectId: row.projectId,
    head: row.head!,
    status: (row.status as ConfigExportStatus | null) ?? null,
    attempts: row.attempts ?? 0,
    lastErrorCode: row.lastErrorCode ?? null,
    lastCommitSha: row.lastCommitSha ?? null,
  }));
}

type StatusWrite = Partial<Omit<typeof configGitExports.$inferInsert, 'projectId' | 'updatedAt'>> & { status: ConfigExportStatus };

/** Insert or update the project's status row. A project deleted meanwhile (`23503`) writes nothing. */
async function writeStatus(projectId: string, set: StatusWrite, now: Date): Promise<void> {
  try {
    await db
      .insert(configGitExports)
      .values({ projectId, ...set, updatedAt: now })
      .onConflictDoUpdate({ target: configGitExports.projectId, set: { ...set, updatedAt: now } });
  } catch (err) {
    if (errorSqlstate(err) === '23503') return;
    throw err;
  }
}

interface Unexported {
  /** The versions to export, oldest first; the volume's creation commit (no parent, no file) is never one. */
  pending: VolumeCommit[];
  /** The walk found the last exported version. */
  anchored: boolean;
  /** Every version id the walk listed, newest first. */
  listed: string[];
}

/** The versions after the last exported one, oldest first. */
async function unexportedVersions(cv: ConfigVolume, exported: string | null): Promise<Unexported> {
  const newer: VolumeCommit[] = [];
  let anchored = false;
  let before: string | undefined;
  for (let page = 0; page < WALK_PAGES && !anchored; page++) {
    const listed = await listVolumeCommits(cv.volume, WALK_PAGE, before ? { before } : {});
    for (const commit of listed) {
      if (commit.id === exported) {
        anchored = true;
        break;
      }
      newer.push(commit);
    }
    if (listed.length < WALK_PAGE) break;
    before = listed.at(-1)!.id;
  }
  const listed = newer.map((commit) => commit.id);
  // A trailer naming a version the volume does not list: export the head alone (a whole tree), not every listed version.
  const wanted = exported !== null && !anchored ? newer.slice(0, 1) : newer;
  return { pending: wanted.reverse().filter((commit) => commit.parent_id), anchored, listed };
}

const gitMode = (bits: number | null | undefined): ExportFile['mode'] => ((bits ?? 0) & 0o111 ? '100755' : '100644');

/** Platinum's answer to a read of a folder (or a link): an entry that is not a regular file. */
const isNotAFile = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_file';
/** Platinum's file-system answer to a read under a file (a folder that became a file): no entry there. */
const isNotADirectory = (err: unknown) => err instanceof DriveStorageError && err.status === 409 && err.code === 'not_a_directory';

/**
 * What version `at` holds at `path`: the file with its mode (the listing's,
 * else Platinum's stat); `gone` when it holds nothing there (Platinum's
 * `path_not_found`, or `409 not_a_directory` for a path under a file);
 * `not_a_file` when it holds a folder there (`409 not_a_file`).
 */
async function readExportFile(cv: ConfigVolume, path: string, at: string, listedMode?: number): Promise<ExportFile | 'gone' | 'not_a_file'> {
  let bytes: Uint8Array;
  try {
    bytes = await readConfigFileBytes(cv, path, { at });
  } catch (err) {
    if (err instanceof RepoFileNotFoundError || isNotADirectory(err)) return 'gone';
    if (isNotAFile(err)) return 'not_a_file';
    throw err;
  }
  const mode = listedMode ?? (await statConfigFileMode(cv, path, at));
  return { path, bytes, mode: gitMode(mode) };
}

const isFile = (read: ExportFile | 'gone' | 'not_a_file'): read is ExportFile => typeof read !== 'string';

/** One version's commit content: the files to write, the exact paths to remove, and what it holds that git cannot keep. */
interface VersionChange {
  writes: ExportFile[];
  deletes: string[];
  /**
   * The paths git cannot keep that the version holds: counted on a whole
   * tree; `carried` when its diff names none (its parent's count stands);
   * null when its diff names one (added or removed: a listing decides).
   */
  unkeepable: number | 'carried' | null;
}

/**
 * A version whose parent was exported: the paths Platinum's diff names
 * (files, and folders as their own entries), read at the version.
 * - A file: written.
 * - Gone (`path_not_found`): the file at that path in `parent`, or every
 *   file under it when it is a folder there (a removed folder), is removed.
 * - A folder now (`not_a_file`): at most the file at exactly that path is
 *   removed (a file that became a folder), never a file under it: the folder
 *   still holds them.
 * A path git cannot keep is left out before it is read; app source and
 * memory are never touched, also under a removed folder.
 */
async function changedSinceParent(cv: ConfigVolume, at: string, target: ExportTarget, parent: string | null): Promise<VersionChange> {
  const changed = (await volumeCommitChangedPaths(cv.volume, at)).filter((path) => !isContentPath(path));
  const paths = changed.filter(isExportablePath);
  const read = await mapWithConcurrency(paths, FILE_CONCURRENCY, (path) => readExportFile(cv, path, at));
  const gone = await filesUnder(target, parent, paths.filter((_, i) => read[i] === 'gone'));
  const folders = paths.filter((_, i) => read[i] === 'not_a_file');
  return {
    writes: read.filter(isFile),
    deletes: [...new Set([...gone.filter((path) => !isContentPath(path)), ...folders])],
    unkeepable: paths.length < changed.length ? null : 'carried',
  };
}

/**
 * Any other version: every file it holds; and a path of the parent commit is
 * removed only when the version does not hold it and the volume held it
 * (`held`: the path index up to this version). Never from `manifest_path`.
 * A path git cannot keep is left out before it is read, and a parent's copy
 * of it stays while the version holds it (git on Linux keeps HFS+ aliases).
 */
async function wholeVersion(cv: ConfigVolume, at: string, target: ExportTarget, parent: string | null, held: Set<string>): Promise<VersionChange> {
  const tree = (await readConfigTree(cv, { at })).filter((entry) => !isContentPath(entry.path));
  const kept = tree.filter((entry) => isExportablePath(entry.path));
  const read = await mapWithConcurrency(kept, FILE_CONCURRENCY, (entry) => readExportFile(cv, entry.path, at, entry.mode));
  const holds = new Set(tree.map((entry) => entry.path));
  const deletes = (await treePaths(target, parent)).filter((path) => !holds.has(path) && !isContentPath(path) && held.has(path));
  return { writes: read.filter(isFile), deletes, unkeepable: tree.length - kept.length };
}

/**
 * The config paths git cannot keep that version `at` holds: one listing.
 * Null when the listing fails: the count only feeds the status, so it never
 * stops the export. The log names the error.
 */
async function countUnkeepable(projectId: string, cv: ConfigVolume, at: string): Promise<number | null> {
  try {
    return (await readConfigTree(cv, { at })).filter((entry) => !isContentPath(entry.path) && !isExportablePath(entry.path)).length;
  } catch (err) {
    logger.warn(`[config-git-export] project ${projectId}: counting the paths git cannot keep in version ${at} failed; the status keeps its code`, {
      error: err instanceof Error ? err.name : typeof err,
    });
    return null;
  }
}

/** Who made the version: the path index first (production Platinum stores no author), then Platinum's own, then Kortix. */
function versionAuthor(commit: VolumeCommit, record: ConfigPathChange | undefined): ConfigAuthor {
  if (record) return record.author;
  const said = commit.on_behalf_of;
  return said ? { kind: authorKindOf(said.kind), id: said.id, label: said.label } : { kind: 'system', id: null, label: 'Kortix' };
}

/**
 * The commit message: the version's message, then the trailer that names the
 * version, and the `Kortix-Actor` / `Kortix-Session` trailers
 * `configCommitMessage` writes, from the version's author (a person's user
 * id; an agent's session id).
 */
export function exportMessage(versionId: string, author: ConfigAuthor, message: string): string {
  const body = message.trim() || `Config version ${versionId}`;
  const actor = author.kind === 'person' ? author.id || 'none' : 'none';
  const session = author.kind === 'agent' ? author.id || 'none' : 'none';
  return `${body}\n\n${CONFIG_VERSION_TRAILER}: ${versionId}\nKortix-Actor: ${actor}\nKortix-Session: ${session}`;
}

/** The error code of a failure: an export error's own; a volume read's `volume_unavailable`; anything else `git_failed`. */
function errorCode(err: unknown): ConfigExportErrorCode {
  if (err instanceof ConfigExportError) return err.code;
  if (err instanceof DriveStorageError) return 'volume_unavailable';
  return 'git_failed';
}

/** The codes of a default branch manifest that keeps the export off it: `failed` at once; only a new head retries. */
const REFUSALS: ReadonlySet<ConfigExportErrorCode> = new Set(['validator_present', 'manifest_unreadable']);

function refuseValidator(found: Exclude<ManifestValidator, null>): ConfigExportError {
  return found === 'declared'
    ? new ConfigExportError('validator_present', 'The default branch declares a workspace validator: a reviewed git change owns the config')
    : new ConfigExportError('manifest_unreadable', 'A default branch manifest does not parse and names config_validator: it may declare a validator');
}

interface ExportRun {
  /** Versions pushed. */
  exported: number;
  /** The newest version git holds and its commit, after the run. */
  last: { versionId: string; commit: string } | null;
  /** Why the run stopped before it exported every pending version. */
  failure: ConfigExportErrorCode | null;
  /** Every version the volume listed is in git now: the head is covered. */
  complete: boolean;
  /** Paths git cannot keep that the newest exported version holds; null: not counted (the run stopped on a failure, or the count failed or could not be made). */
  unkeepable: number | null;
  /** Writes of this run git dropped (a path its own rules refuse). */
  dropped: number;
}

/**
 * Has a push changed the branch's config since the last export? A path that
 * differs between the export commit and the parent, that is not content, and
 * that is config by the volume's path index or by the config rules.
 */
async function configDrifted(target: ExportTarget, parent: string, manifestPath: string | null, heldAt: () => Promise<Set<string>>): Promise<boolean> {
  const changed = (await changedPathsBetween(target, target.exported!.commit, parent)).filter((path) => !isContentPath(path));
  if (changed.length === 0) return false;
  const held = await heldAt();
  return changed.some((path) => held.has(path) || isConfigPath(path, { manifestPath }));
}

/**
 * Export the pending versions of one project to `branch`. Throws
 * {@link ConfigExportError} when nothing could be pushed. `counted`: the
 * commit an `ok` row without `path_skipped` names. While git's last export
 * is that commit, its version holds no path git cannot keep (0). Else the
 * count is unknown: a whole tree of this run counts it, else one listing.
 */
async function exportVersions(project: ProjectRow, cv: ConfigVolume, branch: string, authed: GitBackedProject, counted: string | null): Promise<ExportRun> {
  const target = await openExportTarget(authed, branch);
  const { pending, anchored, listed } = await unexportedVersions(cv, target.exported?.versionId ?? null);
  if (target.exported && !anchored) {
    logger.warn(`[config-git-export] project ${project.projectId}: the last exported version is not among the newest ${WALK_PAGE * WALK_PAGES}; exporting the head alone`);
  }
  // A row counted another commit (another branch or repository): unknown.
  const known = target.exported !== null && target.exported.commit === counted ? 0 : null;
  if (pending.length === 0) {
    // Only a version the walk found is listed: a trailer the volume does not list leaves the count unknown.
    const unkeepable = target.exported ? (known ?? (anchored ? await countUnkeepable(project.projectId, cv, target.exported.versionId) : null)) : 0;
    return { exported: 0, last: target.exported, failure: null, complete: true, unkeepable, dropped: 0 };
  }
  const checkValidator = branch === authed.defaultBranch;
  if (checkValidator && target.parent) {
    const found = await gitManifestValidator(authed, project.manifestPath, target.parent);
    if (found) throw refuseValidator(found);
  }
  const batch = pending.slice(0, VERSIONS_PER_PROJECT);
  const records = await versionRecords(project.projectId, batch.map((commit) => commit.id));
  const built: Array<{ versionId: string; commit: string }> = [];
  let parent = target.parent;
  let previous = anchored ? target.exported!.versionId : null;
  let failure: ConfigExportErrorCode | null = null;
  // How many paths git cannot keep are in the version at `parent`; null: unknown.
  let unkeepable = known;
  let dropped = 0;
  for (const commit of batch) {
    try {
      // The path index up to this version (rows of the versions after it do not count), read only when a step needs it.
      let held: Set<string> | undefined;
      const heldAt = async () => (held ??= await indexedPaths(project.projectId, listed.slice(0, listed.indexOf(commit.id))));
      // The branch's config changed after the last export: the first commit restores the whole version.
      if (built.length === 0 && previous !== null && parent && (await configDrifted(target, parent, project.manifestPath, heldAt))) previous = null;
      const change =
        previous !== null && commit.parent_id === previous
          ? await changedSinceParent(cv, commit.id, target, parent)
          : await wholeVersion(cv, commit.id, target, parent, await heldAt());
      const record = records.get(commit.id);
      const author = versionAuthor(commit, record);
      const next = await buildExportCommit(target, parent, {
        versionId: commit.id,
        writes: change.writes,
        deletes: change.deletes,
        authorName: gitAuthorName(author.label),
        authoredAt: record?.createdAt ?? commit.created_at,
        message: exportMessage(commit.id, author, record?.message ?? commit.message ?? ''),
      });
      const found = checkValidator ? await gitManifestValidator(authed, project.manifestPath, next.sha) : null;
      if (found) throw refuseValidator(found);
      built.push({ versionId: commit.id, commit: next.sha });
      if (change.unkeepable !== 'carried') unkeepable = change.unkeepable;
      dropped += next.dropped;
      parent = next.sha;
      previous = commit.id;
    } catch (err) {
      failure = errorCode(err);
      if (REFUSALS.has(failure)) throw err;
      logger.warn(`[config-git-export] project ${project.projectId}: building the commit of version ${commit.id} failed (${failure})`, {
        error: err instanceof Error ? err.name : typeof err,
      });
      break;
    }
  }
  if (built.length === 0) throw new ConfigExportError(failure ?? 'git_failed', 'No version could be exported');
  const last = built.at(-1)!;
  // Still unknown (a diff named such a path, or no row counted git's last export): one listing counts them; a failed one leaves it unknown.
  if (failure === null && unkeepable === null) unkeepable = await countUnkeepable(project.projectId, cv, last.versionId);
  await pushExport(target, last.commit);
  return { exported: built.length, last, failure, complete: failure === null && built.length === pending.length, unkeepable: failure ? null : unkeepable, dropped };
}

/** Failures in a row before this one: a skip or a success starts the count again. */
const failuresSoFar = (candidate: Candidate) => (candidate.status === 'retrying' || candidate.status === 'failed' ? candidate.attempts : 0);

/**
 * The status after a failed run: back off, or `failed` after 24 h of
 * failures. A moved tip is tried again at the next tick. A validator on the
 * default branch (or a manifest there that may declare one) is `failed` at
 * once: only a new head retries it.
 */
function failureStatus(candidate: Candidate, code: ConfigExportErrorCode, now: Date): StatusWrite {
  const before = failuresSoFar(candidate);
  if (code === 'tip_moved') return { status: 'retrying', attempts: before, lastErrorCode: code, nextAttemptAt: now, failedHeadVersionId: null };
  const attempts = before + 1;
  const failed = REFUSALS.has(code) || failingForMs(attempts) >= FAILED_AFTER_MS;
  return {
    status: failed ? 'failed' : 'retrying',
    attempts,
    lastErrorCode: code,
    nextAttemptAt: failed ? null : new Date(now.getTime() + backoffMs(attempts)),
    failedHeadVersionId: failed ? candidate.head : null,
  };
}

/** Record a skip; the next look waits 10, 20, 40, then 60 minutes for skips in a row. */
async function skip(candidate: Candidate, reason: ConfigExportSkip, now: Date): Promise<number> {
  const skips = candidate.status === 'skipped' ? candidate.attempts + 1 : 1;
  await writeStatus(
    candidate.projectId,
    { status: 'skipped', attempts: skips, lastErrorCode: reason, nextAttemptAt: new Date(now.getTime() + skipWaitMs(skips)), failedHeadVersionId: null },
    now,
  );
  return 0;
}

/** One project: export what is pending and record the status. Answers the versions exported. */
async function exportProject(candidate: Candidate, now: Date): Promise<number> {
  const [project] = await db.select().from(projectsView).where(eq(projectsView.projectId, candidate.projectId)).limit(1);
  // Gone meanwhile: its volume row went with it (cascade), and no status row can be written.
  if (!project) return 0;
  if (project.status === 'archived') return skip(candidate, 'archived', now);
  if (!(await configVolumeFlag(project))) return skip(candidate, 'flag_off', now);
  const cv = servableVolumeHead(candidate.head) ? await findConfigVolume(project.projectId) : null;
  if (!cv) return skip(candidate, 'no_head', now);
  if (!project.repoUrl) return skip(candidate, 'no_remote', now);
  let run: ExportRun;
  try {
    let authed: Awaited<ReturnType<typeof withProjectGitAuth>>;
    try {
      authed = await withProjectGitAuth(project);
    } catch (err) {
      throw new ConfigExportError('git_auth_failed', 'Resolving the repository credential failed', { cause: err });
    }
    const managed = getProjectGitRemote(project, await getProjectGitConnection(project.projectId)).managed;
    // An `ok` row without the code: the version of the commit it names keeps every path.
    const counted = candidate.status === 'ok' && candidate.lastErrorCode === null ? candidate.lastCommitSha : null;
    run = await exportVersions(project, cv, managed ? authed.defaultBranch : OWN_REPO_BRANCH, authed, counted);
  } catch (err) {
    const code = errorCode(err);
    logger.warn(`[config-git-export] project ${project.projectId}: export failed (${code})`, { error: err instanceof Error ? err.name : typeof err });
    await writeStatus(project.projectId, failureStatus(candidate, code, now), now);
    return 0;
  }
  const progress = run.last ? { lastVersionId: run.last.versionId, lastCommitSha: run.last.commit } : {};
  if (run.dropped > 0) logger.warn(`[config-git-export] project ${project.projectId}: git dropped ${run.dropped} write(s) of this run`);
  if (run.unkeepable) logger.warn(`[config-git-export] project ${project.projectId}: the newest exported version holds ${run.unkeepable} path(s) git cannot keep`);
  if (run.failure) {
    await writeStatus(project.projectId, { ...progress, ...failureStatus(candidate, run.failure, now) }, now);
  } else {
    // Everything the volume lists is in git (or there was nothing to export): the candidate's head is covered,
    // also when git's newest export names an older or a newer version (the Postgres head lags Platinum's).
    // The commit is named only when it is the head's own; else no commit is paired with the head.
    const covered = run.complete ? { lastVersionId: candidate.head, lastCommitSha: run.last?.versionId === candidate.head ? run.last.commit : null } : {};
    // An unknown count keeps the row's code; `path_skipped` is the only code of an `ok` row.
    const holdsUnkeepable = run.unkeepable === null ? candidate.lastErrorCode === PATH_SKIPPED : run.unkeepable > 0;
    const lastErrorCode = holdsUnkeepable || run.dropped > 0 ? PATH_SKIPPED : null;
    // A row without the code starts the next run from 0 at the commit it names: with an unknown count it names none, so the next run counts again.
    const uncounted = lastErrorCode === null && run.unkeepable === null ? { lastCommitSha: null } : {};
    await writeStatus(
      project.projectId,
      { status: 'ok', attempts: 0, lastErrorCode, nextAttemptAt: null, failedHeadVersionId: null, ...progress, ...covered, ...uncounted },
      now,
    );
  }
  if (run.exported > 0) logger.info(`[config-git-export] project ${project.projectId}: exported ${run.exported} version(s)`);
  return run.exported;
}

/**
 * One tick of the export job: at most {@link PROJECTS_PER_TICK} projects, two
 * at a time. Answers the versions exported. A project whose run throws gets
 * a failure row with its backoff, and never stops the others.
 */
export async function runConfigGitExportTick(now: Date = new Date()): Promise<number> {
  const candidates = await selectCandidates(now, PROJECTS_PER_TICK);
  const exported = await mapWithConcurrency(candidates, PROJECT_CONCURRENCY, (candidate) =>
    exportProject(candidate, now).catch(async (err: unknown) => {
      logger.error(`[config-git-export] project ${candidate.projectId}: the export run threw`, { error: err instanceof Error ? err.name : typeof err });
      const code = err instanceof ConfigExportError || err instanceof DriveStorageError ? errorCode(err) : 'unexpected';
      await writeStatus(candidate.projectId, failureStatus(candidate, code, now), now).catch((writeErr: unknown) => {
        logger.error(`[config-git-export] project ${candidate.projectId}: writing the failure row failed`, {
          error: writeErr instanceof Error ? writeErr.name : typeof writeErr,
        });
      });
      return 0;
    }),
  );
  return exported.reduce((sum, n) => sum + n, 0);
}
