import { reviewItems } from '@kortix/db';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { callerKortixSessionId } from '../middleware/caller-session';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';
import type { AppEnv } from '../types';
import { readRepoFileBytes, resolveServedCommit } from './git/files';
import { withProjectGitAuth } from './lib/git';
import {
  assertProjectCapability,
  projectCapabilityAllowed,
  type loadProjectForUser,
} from './lib/http-project-access';
import { projectReadView, type ProjectReadView } from './lib/project-read-view';
import { resourceDeniersAtRefs, resourceScopeApplies } from './lib/project-resources';
import { loadVisibleSession, sessionIsTombstoned } from './lib/session-visibility';
import { WorkError, type ReviewWork } from './review-work';

type Project = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

// As in the eval job list, resourceDeniersAtRefs fails closed for a version
// outside the read budget or whose config is unavailable.
const MAX_REVIEW_REFS = 100;
type Files = ReviewWork['files'];
type DenyAt = (ref: string) => { isDenied(path: string): boolean } | null;
const readable = (files: Files, at: DenyAt) =>
  files.length > 0 && files.every(({ path, ref }) => !at(ref)?.isDenied(path));

export function evidenceOf(work: ReviewWork): Files {
  return [...work.files, ...work.events.flatMap((event) => event.files ?? [])];
}

// Read paths and refs only. An earlier revision can still be named in a note,
// so a hidden file hides the entire discussion. Bind the result to the revision
// checked: a concurrent resubmission cannot inherit the previous file check.
export async function scopedWorkWhere(
  projectId: string,
  view: Pick<ProjectReadView, 'where'>,
  deniers: (refs: string[]) => Promise<DenyAt>,
  itemId?: string,
): Promise<SQL> {
  const rows = await db
    .select({
      id: reviewItems.reviewItemId,
      revision: sql<string>`${reviewItems.metadata} #>> '{work,revision}'`,
      files: sql<Files>`(${reviewItems.metadata} #> '{work,files}') ||
      jsonb_path_query_array(${reviewItems.metadata}, '$.work.events[*].files[*]')`,
    })
    .from(reviewItems)
    .where(
      and(
        eq(reviewItems.projectId, projectId),
        itemId ? eq(reviewItems.reviewItemId, itemId) : undefined,
        sql`${reviewItems.metadata} -> 'work' is not null`,
        view.where(reviewItems.originSessionId),
      ),
    )
    .orderBy(desc(reviewItems.updatedAt), desc(reviewItems.reviewItemId));
  if (!rows.length) return sql`false`;
  const refs = [...new Set(rows.flatMap((row) => row.files.map((file) => file.ref)))];
  const at = await deniers(refs);
  const approved = Object.fromEntries(
    rows.filter((row) => readable(row.files, at)).map((row) => [row.id, row.revision]),
  );
  return sql`(${JSON.stringify(approved)}::jsonb ->> ${reviewItems.reviewItemId}::text) = (${reviewItems.metadata} #>> '{work,revision}')`;
}

export async function reviewReadView(
  c: Context<AppEnv>,
  loaded: Project,
  id?: string,
): Promise<ProjectReadView & { workWhere?: SQL }> {
  const view = await projectReadView(c, loaded);
  if (id && !isUuid(id)) return { ...view, workWhere: sql`false` };
  const { row, actor, userId } = loaded;
  const projectId = row.projectId;
  const ctx = { actor, row, projectId };
  if (!(await projectCapabilityAllowed(c, userId, row.accountId, projectId, PROJECT_ACTIONS.PROJECT_FILE_READ))) {
    return { ...view, workWhere: sql`false` };
  }
  if (!(await resourceScopeApplies(ctx))) return view;
  const workWhere = await scopedWorkWhere(
    projectId,
    view,
    (refs) => resourceDeniersAtRefs(ctx, refs, MAX_REVIEW_REFS),
    id,
  );
  return { ...view, workWhere };
}

export async function verifyReviewFiles(c: Context<AppEnv>, loaded: Project, files: ReviewWork['files']) {
  const { row, actor, userId } = loaded;
  await assertProjectCapability(c, userId, row.accountId, row.projectId, PROJECT_ACTIONS.PROJECT_FILE_READ);
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row },
    files.map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(404, 'Review file not found.');
  const project = await withProjectGitAuth(row);
  // Read sequentially so the file reader's size limit also bounds peak memory.
  for (const { ref, path } of files) {
    try {
      if ((await resolveServedCommit(project, ref, { freshOnMiss: true, path })) !== ref)
        throw new WorkError(404, 'Commit not found.');
      await readRepoFileBytes(project, path, ref);
    } catch {
      throw new WorkError(409, 'Could not open the submitted version. Check the file and commit.');
    }
  }
}

export async function reviewOrigin(
  c: Context<AppEnv>,
  loaded: Project,
  sessionId: string,
  files: ReviewWork['files'],
  named?: string,
  resubmission = false,
) {
  const bound = callerKortixSessionId(c);
  if (bound && bound !== sessionId) throw new WorkError(404, 'Session not found.');
  const session = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, bound);
  if (!session || sessionIsTombstoned(session.row) || (!bound && !session.isOwner)) {
    throw new WorkError(404, 'Session not found.');
  }
  const row = session.row;
  const requester = row.initiatorType === 'member' ? row.initiatorId : row.createdBy;
  if (!named && row.initiatorType === 'trigger') throw new WorkError(400, 'Choose a reviewer for scheduled work.');
  if (!resubmission && named && row.initiatorType === 'member' && named !== requester) {
    throw new WorkError(400, 'Send this review to the requester.');
  }
  const reviewerId = named ?? requester;
  if (!reviewerId) throw new WorkError(400, 'Choose a reviewer.');
  const actor = actorForUser(reviewerId, row.accountId);
  const grants = await Promise.all(
    [PROJECT_ACTIONS.PROJECT_REVIEW_ACT, PROJECT_ACTIONS.PROJECT_REVIEW_READ, PROJECT_ACTIONS.PROJECT_FILE_READ].map(
      (action) => authorize(actor, action, { type: 'project', id: row.projectId }),
    ),
  );
  if (
    grants.some((g) => !g.allowed) ||
    !(await loadVisibleSession({ row: loaded.row, userId: reviewerId, actor }, sessionId, null, null))
  ) {
    throw new WorkError(403, 'Choose a reviewer who can open this work.');
  }
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row: loaded.row },
    files.map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(403, 'The reviewer cannot open these files.');
  return { reviewerId, agent: row.agentName };
}
