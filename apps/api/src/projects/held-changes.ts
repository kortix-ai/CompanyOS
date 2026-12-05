/**
 * Held config changes (Config Volume Plan P4.4): the config change of an agent
 * session that a person must decide waits as a change request, never as a
 * version.
 *
 * When (one rule, `configHoldRule` in lib/config-save.ts, asked by the config
 * writers' `saveConfigChange` and by the config version routes,
 * config-versions/service.ts, on a workspace served from its config volume):
 * the writer is an agent session (a session principal that is not My
 * Kortix), and it may not automerge (`agentMayAutomerge`: the project flag
 * `change_request_automerge` is off, or its grant or its role lacks
 * `project.config.automerge`), or check 2, 3, 4 or 5 of `applyConfigChange`
 * refuses the change. Checks 1 and 6 still refuse: merging fixes neither. A
 * person, My Kortix and a system write are never held. A held restore or
 * revert of the config version routes is the change it built; its merge
 * guards that change's own paths, as every held change's.
 *
 * What is stored ({@link holdConfigChange}): a change request with `head_ref`
 * `held:<session_id>` (`HELD_HEAD_REF_PREFIX`, change-requests.ts), `base_ref`
 * the default branch, `origin_session_id` and `opened_by_session` the session,
 * `created_by` the session's person, the title from the newest message, the
 * description from every message, and `metadata.held_change`
 * ({@link HeldChangeRecord}). Its files are rows of `kortix.config_held_files`:
 * the bytes and the mode the save would send; a remove has neither. One held
 * change holds at most `CONFIG_CHANGE_MAX_PATHS` (500) paths and
 * `CONFIG_CHANGE_MAX_BYTES` (25 MiB) of file bytes. The rows are deleted when
 * the request is merged or closed (by a person or by the 7-day expiry), in the
 * transaction that moves its status.
 *
 * One open held change per session: a later held change of the session
 * updates it. Its files replace those paths, its removes join the set (a remove
 * replaces a write of the same path), the base stays the first one, the title
 * takes the newest message, and `updated_at` and the last activity move. While
 * a person's merge claims the request, an update answers 503 `config_busy`.
 *
 * The change request routes serve it with no client change: list and read as
 * any request (the git-only fields are null), the diff
 * ({@link heldChangeDiff}), the merge preview ({@link heldMergePreview}), the
 * merge ({@link mergeHeldChange}), close. A reopen is refused (the files are
 * gone), and so is a revert (no merge commit).
 */
import { CONFIG_CHANGE_MAX_BYTES, CONFIG_CHANGE_MAX_MESSAGE_BYTES, CONFIG_CHANGE_MAX_PATHS, type ConfigAuthor } from '@kortix/api-contract';
import { changeRequests, configHeldFiles } from '@kortix/db';
import { changeRequestReviewPath } from '@kortix/shared/change-request-links';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { DriveStorageError, statVolumeFile } from '../drives/volumes';
import { PROJECT_ACTIONS } from '../iam/actions';
import type { Actor } from '../iam/actor';
import { buildDenialError } from '../iam/denial-message';
import { logger } from '../lib/logger';
import { db, withDbTransaction } from '../shared/db';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import type { MergeChangeRequestResult, MergeRefusal } from './change-request-merge';
import {
  HELD_CHANGE_KEY,
  HELD_HEAD_REF_PREFIX,
  HELD_MERGE_KEY,
  OPENED_BY_SESSION_KEY,
  insertChangeRequest,
  isHeldChangeRequest,
  recordChangeRequestMerge,
  serializeChangeRequest,
  withLastActivity,
} from './change-requests';
import { applyConfigChange, type ConfigChangeHeld, type ConfigChangeOutcome } from './config-source/apply-change';
import { ConfigVersionInvalidError } from './config-source/types';
import { volumeReadUnavailable } from './config-source/volume';
import { CONFIG_SAVE_MAY_HAVE_LANDED, findConfigVolume, readConfigFileBytes, readLiveConfigHead, whileIndexPending, type ConfigVolume } from './config-volume';
import { ATTRIBUTION_LIMITS } from './config-volume/attribution';
import { DIFF_BLOB_FETCH_MAX_BYTES, fileChangePatch, gitFileMode } from './git/commits';
import type { GitCommitFile } from './git/types';
import { boundConfigMessage } from './lib/config-commit-message';
import {
  DIFF_LINE_BUDGET_MS,
  DIFF_TEXT_MAX_BYTES,
  VolumeDiffTooLargeError,
  servedConfigVolume,
  volumeCommitDetail,
  volumeCommitDiff,
  volumeVersionParent,
} from './lib/config-volume-files';
import type { ProjectRow } from './lib/serializers';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** The reason of a change held because its agent may not automerge (no check refused it). */
export const HELD_FOR_AUTOMERGE = 'automerge';

/**
 * `metadata.held_change` (served): the version the change is based on (the
 * first change's), the author it was written as, and why it waits: `automerge`
 * or the code of the check that refused it (`detail`: that refusal's
 * sentence). A refusal reason stays when a later change of the session needs
 * no check. `version_id`: the version the merge saved.
 */
export interface HeldChangeRecord {
  base: string;
  author: ConfigAuthor;
  reason: string;
  detail: string | null;
  version_id?: string;
}

/** The record of a held change request; null for any other request. */
export function heldChangeOf(row: Pick<ChangeRequestRow, 'headRef' | 'metadata'>): HeldChangeRecord | null {
  if (!isHeldChangeRequest(row)) return null;
  const raw = (row.metadata as Record<string, unknown>)[HELD_CHANGE_KEY] as Record<string, unknown>;
  const author = raw.author as Partial<ConfigAuthor> | undefined;
  if (typeof raw.base !== 'string' || !author || typeof author.kind !== 'string') return null;
  return {
    base: raw.base,
    author: { kind: author.kind, id: typeof author.id === 'string' ? author.id : null, label: typeof author.label === 'string' ? author.label : '' },
    reason: typeof raw.reason === 'string' ? raw.reason : HELD_FOR_AUTOMERGE,
    detail: typeof raw.detail === 'string' ? raw.detail : null,
    ...(typeof raw.version_id === 'string' ? { version_id: raw.version_id } : {}),
  };
}

/** The `head_ref` of the held change of `sessionId`. */
export function heldHeadRef(sessionId: string): string {
  return `${HELD_HEAD_REF_PREFIX}${sessionId}`;
}

/** The fields every held answer adds to the writing route's own body (202). */
export type HeldChangeAnswer = {
  held: true;
  change_request: { cr_id: string; number: number; url: string };
  message: string;
};

/** What a writer answers for a change held as request `cr`: the request, the page a person merges it on, one sentence. */
export function heldChangeAnswer(projectId: string, cr: { crId: string; number: number }): HeldChangeAnswer {
  const base = (config.FRONTEND_URL || 'https://kortix.com').replace(/\/+$/, '');
  const url = `${base}${changeRequestReviewPath(projectId, cr.crId)}`;
  return {
    held: true,
    change_request: { cr_id: cr.crId, number: cr.number, url },
    message: `Nothing was saved yet: a person must merge change request #${cr.number} to apply this change (${url}).`,
  };
}

// ─── store ───────────────────────────────────────────────────────────────────

/** A held change could not be stored; nothing was written. */
export interface HoldRefusal {
  ok: false;
  status: 400 | 503;
  code: string;
  error: string;
  detail?: Record<string, unknown>;
}

export type HoldResult = { ok: true; cr: ChangeRequestRow; updated: boolean } | HoldRefusal;

/** The advisory lock key of one session's held change in one project. */
export function heldChangeLockKey(projectId: string, sessionId: string): string {
  return `cr-held-change:${projectId}:${sessionId}`;
}

class HeldChangeTooLarge extends Error {
  constructor(readonly paths: number, readonly bytes: number) {
    super('held change too large');
  }
}

/** The most code points of a held request's title: the first line of its newest message. */
const TITLE_MAX_CODE_POINTS = 200;

function titleOf(message: string): string {
  const first = message.split('\n')[0]?.trim() || 'Config change';
  return boundConfigMessage(first, CONFIG_CHANGE_MAX_MESSAGE_BYTES, TITLE_MAX_CODE_POINTS);
}

/** The description after `message`: every message, oldest first, one per line, within the bound of one change message. */
function descriptionAfter(previous: string, message: string): string {
  if (!previous) return message;
  if (previous === message || previous.endsWith(`\n${message}`)) return previous;
  return boundConfigMessage(`${previous}\n${message}`, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message);
}

/** A live merge claim (`held_merge`) on the row at `now`. */
function mergeClaimLive(row: Pick<ChangeRequestRow, 'metadata'>, now: Date): boolean {
  const claim = (row.metadata as Record<string, unknown> | null)?.[HELD_MERGE_KEY] as { expires_at?: unknown } | undefined;
  const expires = typeof claim?.expires_at === 'string' ? Date.parse(claim.expires_at) : Number.NaN;
  return Number.isFinite(expires) && expires > now.getTime();
}

/**
 * Store `held`, the change of session `sessionId`, as its open held change
 * request: a new one, or the one the session holds open (see the header).
 * One transaction under a try-lock of the session (`heldChangeLockKey`): a
 * second write of the session at the same moment answers 503 `config_busy`,
 * as does an update while a person's merge claims the request. Past 500 paths
 * or 25 MiB in all: 400 `config_change_too_large`. A refusal writes nothing.
 */
export async function holdConfigChange(input: {
  project: Pick<ProjectRow, 'projectId' | 'accountId' | 'defaultBranch'>;
  sessionId: string;
  /** The person the session acts for: the request's `created_by`. */
  createdBy: string;
  held: ConfigChangeHeld;
  message: string;
}): Promise<HoldResult> {
  const { project, sessionId, held, message } = input;
  const busy = (error: string): HoldRefusal => ({ ok: false, status: 503, code: 'config_busy', error, detail: { retryable: true } });
  try {
    return await withDbTransaction(async (): Promise<HoldResult> => {
      const [lock] = await db.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${heldChangeLockKey(project.projectId, sessionId)}, 0)) as locked`,
      );
      if (!lock?.locked) return busy('Another config write of this session is being held right now. Nothing was saved. Try again.');
      const now = new Date();
      const [open] = await db
        .select()
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.projectId, project.projectId),
            eq(changeRequests.headRef, heldHeadRef(sessionId)),
            eq(changeRequests.originSessionId, sessionId),
            eq(changeRequests.status, 'open'),
          ),
        )
        .orderBy(desc(changeRequests.number))
        .limit(1)
        .for('update');
      if (open && mergeClaimLive(open, now)) {
        return busy(`A person is merging change request #${open.number} right now. Nothing was saved. Try again after the merge.`);
      }
      const reason = held.needs_person?.code ?? null;
      const detail = held.needs_person?.error ?? null;
      let row: ChangeRequestRow;
      if (open) {
        const prior = heldChangeOf(open);
        const record: HeldChangeRecord = {
          base: prior?.base ?? held.base,
          author: prior?.author ?? held.author,
          // A reason a check gave stays until another check gives one.
          reason: reason ?? prior?.reason ?? HELD_FOR_AUTOMERGE,
          detail: reason ? detail : (prior?.detail ?? null),
        };
        const [updated] = await db
          .update(changeRequests)
          .set({
            title: titleOf(message),
            description: descriptionAfter(open.description, message),
            updatedAt: now,
            // An update is activity: it keeps the request from the 7-day expiry (lastActivitySql).
            metadata: withLastActivity(now, sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [HELD_CHANGE_KEY]: record })}::jsonb`),
          })
          .where(eq(changeRequests.crId, open.crId))
          .returning();
        row = updated!;
      } else {
        const record: HeldChangeRecord = { base: held.base, author: held.author, reason: reason ?? HELD_FOR_AUTOMERGE, detail };
        // Inside this transaction: each number allocation is a savepoint.
        const inserted = await insertChangeRequest(
          {
            accountId: project.accountId,
            projectId: project.projectId,
            title: titleOf(message),
            description: message,
            baseRef: project.defaultBranch,
            headRef: heldHeadRef(sessionId),
            status: 'open',
            originSessionId: sessionId,
            createdBy: input.createdBy,
            metadata: { [OPENED_BY_SESSION_KEY]: sessionId, [HELD_CHANGE_KEY]: record },
          },
          withDbTransaction,
        );
        if (!inserted) return busy('No change request number could be allocated. Nothing was saved. Try again.');
        row = inserted;
      }
      const files = [
        ...held.files.map((f) => ({ crId: row.crId, path: f.path, content: Buffer.from(f.bytes), mode: f.mode, updatedAt: now })),
        ...held.removes.map((path) => ({ crId: row.crId, path, content: null, mode: null, updatedAt: now })),
      ];
      // Never empty: check 1 refuses an empty change (`config_change_empty`).
      if (files.length === 0) throw new Error('A held config change named no path');
      await db
        .insert(configHeldFiles)
        .values(files)
        .onConflictDoUpdate({
          target: [configHeldFiles.crId, configHeldFiles.path],
          set: { content: sql`excluded.content`, mode: sql`excluded.mode`, updatedAt: sql`excluded.updated_at` },
        });
      const [size] = await db.execute<{ paths: number; bytes: string }>(
        sql`select count(*)::int as paths, coalesce(sum(octet_length(${configHeldFiles.content})), 0)::bigint as bytes
              from ${configHeldFiles} where ${configHeldFiles.crId} = ${row.crId}`,
      );
      const paths = Number(size?.paths ?? 0);
      const bytes = Number(size?.bytes ?? 0);
      // Thrown, so the transaction writes nothing.
      if (paths > CONFIG_CHANGE_MAX_PATHS || bytes > CONFIG_CHANGE_MAX_BYTES) throw new HeldChangeTooLarge(paths, bytes);
      return { ok: true, cr: row, updated: open !== undefined };
    });
  } catch (error) {
    if (!(error instanceof HeldChangeTooLarge)) throw error;
    return {
      ok: false,
      status: 400,
      code: 'config_change_too_large',
      error:
        `The held change of this session would name ${error.paths} paths and ${error.bytes} bytes; one holds at most ${CONFIG_CHANGE_MAX_PATHS} paths and ${CONFIG_CHANGE_MAX_BYTES} bytes. ` +
        'Nothing was saved. A person merges or closes it first.',
    };
  }
}

/** One held path: its bytes (null for a remove) and the mode the save would send (null when the store names none). */
interface HeldFile {
  path: string;
  content: Buffer | null;
  mode: number | null;
}

/** The held files of request `crId`, in byte order of their paths. At most 500 rows (the store's bound). */
async function heldFilesOf(crId: string): Promise<HeldFile[]> {
  const rows = await db
    .select({ path: configHeldFiles.path, content: configHeldFiles.content, mode: configHeldFiles.mode })
    .from(configHeldFiles)
    .where(eq(configHeldFiles.crId, crId))
    .orderBy(asc(configHeldFiles.path));
  return rows.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

// ─── merge ───────────────────────────────────────────────────────────────────

/**
 * How long a merge claims a held request (`held_merge`): an update of the
 * session and a second merge are refused while it is live. Far above the
 * request deadline (25 s), so a merge that runs to its end keeps its claim;
 * a crashed merge frees the request after it.
 */
export const HELD_MERGE_CLAIM_MS = 5 * 60_000;

/** Claim the open request `crId` for one merge; false when it is not open or another merge holds a live claim. */
async function claimHeldMerge(crId: string, token: string, now: Date): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + HELD_MERGE_CLAIM_MS).toISOString();
  const claimed = await db
    .update(changeRequests)
    .set({ metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [HELD_MERGE_KEY]: { token, expires_at: expiresAt } })}::jsonb` })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'open'),
        sql`not coalesce(kortix.try_timestamptz(${changeRequests.metadata} -> ${HELD_MERGE_KEY} ->> 'expires_at') > ${now.toISOString()}::timestamptz, false)`,
      ),
    )
    .returning({ crId: changeRequests.crId });
  return claimed.length > 0;
}

/** Drop this merge's claim; a claim another merge took after it expired stays. */
async function releaseHeldMerge(crId: string, token: string): Promise<void> {
  await db
    .update(changeRequests)
    .set({ metadata: sql`${changeRequests.metadata} - ${HELD_MERGE_KEY}::text` })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata} -> ${HELD_MERGE_KEY} ->> 'token' = ${token}`));
}

function refuse<S extends MergeRefusal['status']>(status: S, code: string, body: Record<string, unknown>): MergeRefusal & { status: S } {
  return { ok: false, status, code, body: { ...body, code } };
}

/** 409 `CR_HELD_BASE_UNAVAILABLE`: the version a held change is based on is not served (the workspace left its volume, or the version is gone). */
function baseUnavailable(cr: Pick<ChangeRequestRow, 'number'>): MergeRefusal & { status: 409 } {
  return refuse(409, 'CR_HELD_BASE_UNAVAILABLE', {
    error: `The config version change request #${cr.number} is based on is not served now. Nothing was merged. Close it; the agent makes the change again.`,
  });
}

/** 409 `CR_HELD_FILES_GONE`: a closed held change keeps no files. */
function filesGone(cr: Pick<ChangeRequestRow, 'number' | 'status'>): MergeRefusal & { status: 409 } {
  return refuse(409, 'CR_HELD_FILES_GONE', {
    error: `Change request #${cr.number} is ${cr.status}: its held change is gone. The agent makes the change again.`,
  });
}

const MAY_HAVE_LANDED = new Set<string>(Object.values(CONFIG_SAVE_MAY_HAVE_LANDED));
const DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

/** A refusal of `applyConfigChange` as the merge route answers it (`change-request-merge.ts`'s codes). */
function mergeRefusal(cr: Pick<ChangeRequestRow, 'number'>, outcome: Exclude<ConfigChangeOutcome, { status: 'applied' }>): MergeRefusal {
  if (outcome.status === 'head_moved') return baseUnavailable(cr);
  const { code, error } = outcome;
  if (code === 'config_conflict' || code === 'config_path_not_found') {
    // A file another write moved since the base (the restore's guard), or a remove of a path the base no longer holds.
    const conflicts = outcome.files ?? outcome.paths ?? [];
    return refuse(409, 'MERGE_CONFLICT', {
      error: `Another write changed ${conflicts.join(', ')} since change request #${cr.number} was held. Nothing was merged. Close it; the agent makes the change again on the current config.`,
      conflicts,
    });
  }
  if (code === 'config_base_invalid' || code === 'config_base_unknown') return baseUnavailable(cr);
  const findings = { findings: outcome.findings ?? [], findings_total: outcome.findings_total ?? 0 };
  if (code === 'config_secret_detected') {
    return refuse(409, 'CR_SECRET_DETECTED', {
      error: `Change request #${cr.number} adds what looks like a secret. Nothing was merged.`,
      ...findings,
      remediation:
        'Store the value as a Kortix secret (`kortix secrets request <NAME>`) and read it from the environment; the agent makes the change again. ' +
        `A person who checked the finding may merge anyway: \`kortix cr merge ${cr.number} --allow-secrets\`.`,
    });
  }
  if (code === 'config_secret_override_refused') {
    return refuse(403, 'CR_SECRET_OVERRIDE_REFUSED', { error: `${error}`, ...findings, remediation: 'Only a person merges past the secret check.' });
  }
  if (outcome.http_status === 403) {
    // The merging person lacks a right the checks ask for: thrown as the route's own permission check throws it.
    const action = outcome.action ?? PROJECT_ACTIONS.PROJECT_FILE_WRITE;
    return { ok: false, status: 403, code, body: { error, code, action }, rethrow: buildDenialError(action, code, error) };
  }
  if (code === 'MANIFEST_INVALID') {
    return refuse(422, 'MANIFEST_INVALID', {
      error: `The config change request #${cr.number} would save does not validate. Nothing was merged.`,
      issues: outcome.issues ?? [],
      ...(outcome.issue_count !== undefined ? { issue_count: outcome.issue_count } : {}),
    });
  }
  if (outcome.http_status === 503) return refuse(503, code, { error, ...(outcome.retryable ? { retryable: true } : {}) });
  return refuse(409, code, { error });
}

/**
 * The one call site of what follows a held change's merge. Config Volume Plan
 * P4.5 builds it there (the change request merge events and notices). The
 * version's own after-save steps (its compile record, its path index,
 * `notifyConfigVersionSaved`) already ran in `applyConfigChange`.
 */
export async function afterHeldChangeMerged(merged: { project: Pick<ProjectRow, 'projectId'>; row: ChangeRequestRow; versionId: string }): Promise<void> {
  logger.info('[held-changes] a held config change merged', { projectId: merged.project.projectId, crId: merged.row.crId, versionId: merged.versionId });
}

export interface HeldMergeInput {
  /** The merging person; the route refuses a session principal before this (403 `CR_HELD_NEEDS_PERSON`). */
  actor: Actor;
  /** `c.get('authType')`: with the actor, decides whether the merger saves past a secret (`allowSecrets`). */
  authType: string | undefined;
  project: ProjectRow;
  /** The row, read and found `open` by the route. */
  cr: ChangeRequestRow;
  /** The version message; default `Merge CR #<n>: <title>` and the request's description. */
  message: string | null;
  allowSecrets: boolean;
  /** Stored as `merged_by`. */
  mergedBy: string;
}

/**
 * Merge held request `input.cr`: `applyConfigChange` with its files, removes
 * and base, as the merging person, so every check runs with that person's
 * rights and a secret needs their `allowSecrets`. A file another write moved
 * since the base answers 409 `MERGE_CONFLICT`, nothing saved, the request open
 * with its files. Applied: the request is `merged` (`merged_by`, `merged_at`,
 * `metadata.held_change.version_id`; the git-only fields stay null) and its
 * files are deleted, in one transaction. The merge claims the request first
 * (`HELD_MERGE_CLAIM_MS`): a second merge at the same time answers 409
 * `CR_HELD_MERGE_BUSY`. The answer is today's merge body; `merge` names the
 * version (`merge_commit_sha`), and the version it was saved on.
 */
export async function mergeHeldChange(input: HeldMergeInput): Promise<MergeChangeRequestResult> {
  const { cr, project } = input;
  const record = heldChangeOf(cr);
  if (!record) return filesGone(cr);
  const token = crypto.randomUUID();
  if (!(await claimHeldMerge(cr.crId, token, new Date()))) {
    return refuse(409, 'CR_HELD_MERGE_BUSY', { error: `Another merge of change request #${cr.number} runs right now, or it is no longer open. Nothing was merged.` });
  }
  const release = () =>
    releaseHeldMerge(cr.crId, token).catch((error: unknown) =>
      logger.warn('[held-changes] could not release a merge claim; it expires by itself', { projectId: project.projectId, crId: cr.crId, error: error instanceof Error ? error.name : typeof error }),
    );
  let outcome: ConfigChangeOutcome;
  let cv: ConfigVolume | null;
  let headBefore: string | null;
  try {
    const files = await heldFilesOf(cr.crId);
    if (files.length === 0) {
      await release();
      return filesGone(cr);
    }
    cv = await servedConfigVolume(project);
    if (!cv) {
      await release();
      return baseUnavailable(cr);
    }
    headBefore = await readLiveConfigHead(cv).catch(() => null);
    const description = cr.description && cr.description !== cr.title ? `\n\n${cr.description}` : '';
    const message = input.message ?? `Merge CR #${cr.number}: ${cr.title}${description}`;
    outcome = await applyConfigChange(
      input.actor,
      project,
      {
        files: files.filter((f) => f.content !== null).map((f) => ({ path: f.path, content: DECODER.decode(f.content!) })),
        removes: files.filter((f) => f.content === null).map((f) => f.path),
        base: record.base,
        message: boundConfigMessage(message, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message),
        allowSecrets: input.allowSecrets,
      },
      { authType: input.authType ?? '', sessionPrincipal: false },
    );
  } catch (error) {
    await release();
    if (error instanceof DriveStorageError && error.code && MAY_HAVE_LANDED.has(error.code)) {
      logger.warn('[held-changes] the outcome of a held change merge is not known', { projectId: project.projectId, crId: cr.crId, code: error.code });
      return refuse(error.status === 409 ? 409 : 503, error.code, { error: 'The merge may have landed. Read the change request and the config again before you merge it again.' });
    }
    throw volumeReadUnavailable(project.projectId, error) ?? error;
  }
  if (outcome.status !== 'applied') {
    await release();
    return mergeRefusal(cr, outcome);
  }
  const versionId = outcome.version.id;
  const merged = await withDbTransaction(async () => {
    const result = await recordChangeRequestMerge(
      cr.crId,
      { mergedAt: new Date(), mergedBy: input.mergedBy, mergeCommitSha: null, headCommitSha: null, baseCommitSha: null },
      { [HELD_CHANGE_KEY]: { ...record, version_id: versionId } },
    );
    if (result.applied) await db.delete(configHeldFiles).where(eq(configHeldFiles.crId, cr.crId));
    return result;
  });
  if (!merged.applied) {
    await release();
    logger.warn('[held-changes] a held change saved a version, and the request was merged already', { projectId: project.projectId, crId: cr.crId, versionId });
    return refuse(409, 'CR_ALREADY_MERGED', { error: 'Change request is merged' });
  }
  // The version it was saved on: the head itself when the change equaled it, else the version's parent.
  const baseBefore =
    versionId === headBefore
      ? versionId
      : ((await volumeVersionParent(cv, versionId).catch(() => null)) ?? headBefore ?? record.base);
  await afterHeldChangeMerged({ project, row: merged.row, versionId });
  return {
    ok: true,
    row: merged.row,
    body: {
      change_request: serializeChangeRequest(merged.row),
      merge: { merge_commit_sha: versionId, fast_forward: baseBefore === record.base, base_sha_before: baseBefore, base_sha_after: versionId },
      also_merged: [],
    },
  };
}

// ─── diff and merge preview ──────────────────────────────────────────────────

/** Volume stats and file reads one held diff runs at once. */
export const HELD_DIFF_CONCURRENCY = 8;
/** The most bytes of patch text one held diff answers; over it, `patch` is '' and `patch_truncated` true. */
export const HELD_PATCH_MAX_BYTES = 2 * 1024 * 1024;

/** The diff route's body for a held change, in today's shape. `head_sha` is '' while no version holds the change. */
export interface HeldDiff {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  files: GitCommitFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  patch: string;
  patch_truncated: boolean;
}

/** A refusal is 409: `CR_HELD_FILES_GONE` or `CR_HELD_BASE_UNAVAILABLE`. A volume outage throws (503). */
export type HeldDiffResult = { ok: true; diff: HeldDiff } | (MergeRefusal & { status: 409 });

/** A version the volume does not know (`ConfigVersionInvalidError`, or Platinum's own answer). */
function isUnknownVersion(error: unknown): boolean {
  return error instanceof ConfigVersionInvalidError || (error instanceof DriveStorageError && (error.code === 'commit_not_found' || error.code === 'read_point_gone'));
}

/** One path at version `at`: its size and permission bits (null when the stat names none), or null for no file. One Platinum stat (again while the version's index is pending). */
async function fileAt(cv: ConfigVolume, path: string, at: string): Promise<{ size: number; mode: number | null } | null> {
  try {
    const stat = await whileIndexPending(() => statVolumeFile(cv.volume, `/${path}`, at));
    if (stat.type !== 'file') return null;
    const bits = (stat.mode ?? 0) & 0o7777;
    return { size: stat.size, mode: bits === 0 ? null : bits };
  } catch (error) {
    if (error instanceof DriveStorageError && error.status === 404 && error.code === 'path_not_found') return null;
    throw error;
  }
}

/**
 * The diff of held request `cr`, in the diff route's shape.
 *
 * Open: its files against its base. Every read is bounded by the held change,
 * never by the size of the config: one stat per held path at the base (at
 * most 500, {@link HELD_DIFF_CONCURRENCY} at once); the base's bytes of those
 * paths only when they hold at most `DIFF_BLOB_FETCH_MAX_BYTES` (64 MiB) in
 * all (else the files are listed by presence, without counts, and the patch
 * is ''); the held bytes are at most 25 MiB (the store's bound). Each file is
 * diffed as git does (`fileChangePatch`): a line diff only when its two sides
 * hold at most `DIFF_TEXT_MAX_BYTES` (1 MiB), all files sharing one
 * `DIFF_LINE_BUDGET_MS` (250 ms) budget; past either, git's binary form. A
 * patch over {@link HELD_PATCH_MAX_BYTES} (2 MiB) answers '' and
 * `patch_truncated`.
 *
 * Merged: the saved version against the version before it (`volumeCommitDiff`,
 * with its own bounds). Closed: 409 `CR_HELD_FILES_GONE`.
 */
export async function heldChangeDiff(project: Pick<ProjectRow, 'projectId'>, cr: ChangeRequestRow): Promise<HeldDiffResult> {
  const record = heldChangeOf(cr);
  if (!record || cr.status === 'closed') return filesGone(cr);
  const cv = await findConfigVolume(project.projectId);
  if (!cv) return baseUnavailable(cr);
  try {
    if (cr.status === 'merged') {
      if (!record.version_id) return filesGone(cr);
      return { ok: true, diff: await versionDiff(cv, project.projectId, record.version_id) };
    }
    const files = await heldFilesOf(cr.crId);
    if (files.length === 0) return filesGone(cr);
    return { ok: true, diff: await openDiff(cv, record.base, files) };
  } catch (error) {
    if (isUnknownVersion(error)) return baseUnavailable(cr);
    throw volumeReadUnavailable(project.projectId, error) ?? error;
  }
}

async function openDiff(cv: ConfigVolume, base: string, held: HeldFile[]): Promise<HeldDiff> {
  const before = await mapWithConcurrency(held, HELD_DIFF_CONCURRENCY, (f) => fileAt(cv, f.path, base));
  const baseBytes = before.reduce((sum, state) => sum + (state ? state.size : 0), 0);
  const read = baseBytes <= DIFF_BLOB_FETCH_MAX_BYTES;
  const old = read
    ? await mapWithConcurrency(held, HELD_DIFF_CONCURRENCY, (f, i) => (before[i] ? readConfigFileBytes(cv, f.path, { at: base }) : Promise.resolve(null)))
    : held.map(() => null);
  const out: HeldDiff = { base_sha: base, head_sha: '', merge_base: base, files: [], files_changed: 0, additions: 0, deletions: 0, patch: '', patch_truncated: !read };
  const deadline = performance.now() + DIFF_LINE_BUDGET_MS;
  let patchBytes = 0;
  for (const [i, file] of held.entries()) {
    const was = before[i]!;
    // A remove of a path the base does not hold changes nothing here (the merge answers it as a conflict).
    if (was === null && file.content === null) continue;
    const oldMode = gitFileMode(was?.mode ?? undefined);
    const newMode = gitFileMode(file.mode ?? was?.mode ?? undefined);
    if (!read) {
      out.files.push({ path: file.path, old_path: null, status: was === null ? 'added' : file.content === null ? 'deleted' : 'modified', additions: 0, deletions: 0 });
      continue;
    }
    const oldBytes = old[i] ?? null;
    if (oldBytes && file.content && oldMode === newMode && Buffer.compare(oldBytes, file.content) === 0) continue;
    const change = fileChangePatch(file.path, was ? oldBytes : null, file.content, {
      oldMode,
      newMode,
      patch: true,
      maxTextBytes: DIFF_TEXT_MAX_BYTES,
      timeoutMs: deadline - performance.now(),
    });
    out.files.push({ path: file.path, old_path: null, status: change.status, additions: change.additions, deletions: change.deletions });
    out.additions += change.additions;
    out.deletions += change.deletions;
    if (out.patch_truncated) continue;
    patchBytes += Buffer.byteLength(change.patch, 'utf8');
    if (patchBytes > HELD_PATCH_MAX_BYTES) {
      out.patch = '';
      out.patch_truncated = true;
    } else {
      out.patch += change.patch;
    }
  }
  out.files_changed = out.files.length;
  return out;
}

/** A merged held change: the version its merge saved, against the version before it. */
async function versionDiff(cv: ConfigVolume, projectId: string, versionId: string): Promise<HeldDiff> {
  const parent = await volumeVersionParent(cv, versionId);
  const detail = await volumeCommitDetail(cv, projectId, versionId);
  let patch = '';
  let truncated = false;
  try {
    const diff = await volumeCommitDiff(cv, projectId, versionId, null);
    // Its first line names the version, as git's does the commit.
    patch = diff.patch.slice(diff.patch.indexOf('\n') + 1);
  } catch (error) {
    if (!(error instanceof VolumeDiffTooLargeError)) throw error;
    truncated = true;
  }
  if (Buffer.byteLength(patch, 'utf8') > HELD_PATCH_MAX_BYTES) {
    patch = '';
    truncated = true;
  }
  const files = detail.files;
  return {
    base_sha: parent ?? versionId,
    head_sha: versionId,
    merge_base: parent,
    files,
    files_changed: files.length,
    additions: files.reduce((sum, f) => sum + f.additions, 0),
    deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    patch,
    patch_truncated: truncated,
  };
}

/** The merge preview route's body for a held change. */
export interface HeldMergePreview {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  can_fast_forward: boolean;
  can_merge: boolean;
  conflicts: string[];
  is_up_to_date: boolean;
}

/**
 * The merge preview of held request `cr`, read from Postgres only (no volume
 * read): `base_sha` the recorded head, `merge_base` the held base. Open on a
 * workspace served from its volume: `can_merge` true and no conflict named;
 * a file another write moved since the base shows at the merge (409
 * `MERGE_CONFLICT`). Merged or closed: `can_merge` false.
 */
export async function heldMergePreview(project: ProjectRow, cr: ChangeRequestRow): Promise<HeldMergePreview> {
  const record = heldChangeOf(cr);
  const base = record?.base ?? '';
  if (cr.status !== 'open' || !record) {
    return { base_sha: record?.version_id ?? base, head_sha: '', merge_base: base || null, can_fast_forward: false, can_merge: false, conflicts: [], is_up_to_date: cr.status === 'merged' };
  }
  const cv = await servedConfigVolume(project);
  const head = cv?.head ?? base;
  return { base_sha: head, head_sha: '', merge_base: base, can_fast_forward: head === base, can_merge: cv !== null, conflicts: [], is_up_to_date: false };
}
