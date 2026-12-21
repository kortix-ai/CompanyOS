import { reviewItems } from '@kortix/db';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { accountMembersAmong } from '../iam/membership-read';
import { resolveAndAuthorizeAgentAs } from './lib/agent-access';
import { deliveredAgent } from './session-lifecycle/delivery-agent-grant';
import { ACCOUNT_ACTIONS, PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { callerKortixSessionId } from '../middleware/caller-session';
import { db } from '../shared/db';
import { isUuid } from '../shared/validate';
import type { AppEnv } from '../types';
import { mayPromptSessions } from '../notifications/access';
import { fileRiskReason, RISK_MAX_LINES } from './change-request-risk';
import { scanFilePatches } from './secret-scan';
import { refreshMirror, runGit } from './git/mirror';
import { resolveServedCommit } from './git/files';
import { configSourceFor } from './config-source';
import { withProjectGitAuth } from './lib/git';
import { assertConfigRead, type loadProjectForUser } from './lib/http-project-access';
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
/** The newest work rows a path-scoped reader is checked against per request. */
const SCOPED_WORK_ROWS = 300;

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
    .orderBy(desc(reviewItems.updatedAt), desc(reviewItems.reviewItemId))
    // Bounded per request. A path-scoped reader does not see older outputs past
    // this window: hidden, never shown unchecked.
    .limit(itemId ? 1 : SCOPED_WORK_ROWS);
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
  // Outputs are workspace files: a reader needs the whole file read, not a path level.
  const fileRead = await assertConfigRead(c, row.accountId, projectId, { row, paths: [''], under: true }).then(
    (verdict) => verdict.fileRead,
    () => false,
  );
  if (!fileRead) return { ...view, workWhere: sql`false` };
  if (!(await resourceScopeApplies(ctx))) return view;
  const workWhere = await scopedWorkWhere(
    projectId,
    view,
    (refs) => resourceDeniersAtRefs(ctx, refs, MAX_REVIEW_REFS),
    id,
  );
  return { ...view, workWhere };
}

export async function promptableWorkSessions(
  loaded: Project,
  view: ProjectReadView,
  items: { origin_session_id?: string | null; metadata: Record<string, unknown> }[],
) {
  const ids = items.flatMap((item) => (item.metadata?.work && item.origin_session_id ? [item.origin_session_id] : []));
  const openable = await view.openableSessionIds(ids);
  return mayPromptSessions(loaded.userId, loaded.row.accountId, [...openable]);
}

// Only bounded, passive text at the submitted commit can go to an automated reviewer.
// Missing mode, unreadable text and incomplete checks all require a person.
async function lowRiskDocument(
  project: Awaited<ReturnType<typeof withProjectGitAuth>>,
  manifest: string,
  path: string,
  ref: string,
  bytes: Buffer,
): Promise<boolean> {
  if (!/\.(txt|md|markdown|csv|tsv)$/i.test(path) || bytes.length > 60000 || bytes.includes(0)) return false;
  try {
    const mirror = await refreshMirror(project, false, { freshRef: ref });
    const { stdout } = await runGit(['--literal-pathspecs', 'ls-tree', '-z', ref, '--', path], mirror, false);
    const mode = /^([0-9]+) blob [0-9a-f]+\t/.exec(stdout)?.[1];
    if (mode !== '100644' || fileRiskReason({ path, status: 'A', oldMode: '000000', newMode: mode }, manifest))
      return false;
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
    if (lines.length > RISK_MAX_LINES) return false;
    const scan = scanFilePatches([
      { path, lines: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => '+' + line)] },
    ]);
    return scan.total === 0 && !scan.unscanned;
  } catch {
    return false;
  }
}

export async function verifyReviewFiles(c: Context<AppEnv>, loaded: Project, files: ReviewWork['files']) {
  const { row, actor, userId } = loaded;
  const { fileRead } = await assertConfigRead(c, row.accountId, row.projectId, { row, paths: files.map((f) => f.path) });
  if (!fileRead) throw new WorkError(404, 'Review file not found.');
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row },
    files.map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(404, 'Review file not found.');
  const project = await withProjectGitAuth(row);
  let lowRisk = files.length > 0;
  // Read sequentially so the file reader's size limit also bounds peak memory.
  for (const { ref, path } of files) {
    try {
      if ((await resolveServedCommit(project, ref, { freshOnMiss: true, path })) !== ref)
        throw new WorkError(404, 'Commit not found.');
      const bytes = Buffer.from(await configSourceFor(row).readFileBytes(path, { at: ref }));
      lowRisk &&= await lowRiskDocument(project, row.manifestPath ?? 'kortix.yaml', path, ref, bytes);
    } catch {
      throw new WorkError(409, 'Could not open the submitted version. Check the file and commit.');
    }
  }
  return lowRisk ? ('low' as const) : ('high' as const);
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
  await checkReviewerAccess(loaded, sessionId, files, reviewerId);
  return { reviewerId, agent: row.agentName };
}

async function checkReviewerAccess(loaded: Project, sessionId: string, files: Files, reviewerId: string) {
  const row = loaded.row;
  const actor = actorForUser(reviewerId, row.accountId);
  const grants = await Promise.all(
    [PROJECT_ACTIONS.PROJECT_REVIEW_ACT, PROJECT_ACTIONS.PROJECT_REVIEW_READ, PROJECT_ACTIONS.PROJECT_FILE_READ].map(
      (action) => authorize(actor, action, { type: 'project', id: row.projectId }),
    ),
  );
  const session = await loadVisibleSession({ row, userId: reviewerId, actor }, sessionId, null, null);
  if (grants.some((g) => !g.allowed) || !session || sessionIsTombstoned(session.row)) {
    throw new WorkError(403, 'Choose a reviewer who can open this work.');
  }
  const at = await resourceDeniersAtRefs(
    { actor, projectId: row.projectId, row: loaded.row },
    files.map((f) => f.ref),
    MAX_REVIEW_REFS,
  );
  if (!readable(files, at)) throw new WorkError(403, 'The reviewer cannot open these files.');
  return { actor, session: session.row };
}

// A handoff never grants access. Check the entire history and the agent the next response will run.
export async function eligibleReviewers(loaded: Project, sessionId: string, work: ReviewWork, ids: string[]) {
  const { row, userId } = loaded;
  if (
    !ids.length ||
    work.reviewer_id !== userId ||
    !(await authorize(loaded.actor, ACCOUNT_ACTIONS.MEMBER_READ)).allowed
  )
    return [];
  const candidates = await accountMembersAmong(row.accountId, ids);
  const files = evidenceOf(work);
  const agent = await deliveredAgent(sessionId, undefined);
  const eligible: string[] = [];
  for (const { userId: candidate } of candidates) {
    if (candidate === userId) continue;
    try {
      const { actor, session } = await checkReviewerAccess(loaded, sessionId, files, candidate);
      if (!(await mayPromptSessions(candidate, row.accountId, [sessionId])).has(sessionId)) continue;
      await resolveAndAuthorizeAgentAs(
        actor,
        undefined,
        { row, userId: candidate },
        row.projectId,
        agent ?? null,
        session.agentName,
        'project.session.start',
        session.spaceId,
        sessionId,
      );
      eligible.push(candidate);
    } catch (error) {
      if (!(error instanceof WorkError || (error instanceof HTTPException && error.status === 403))) throw error;
    }
  }
  return eligible;
}
