import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { approvalCallerOf } from './http-approval-caller';
import { mapWithConcurrency } from '../../shared/map-with-concurrency';
import { assertConfigRead, loadProjectForUser, projectCapabilityAllowed } from './http-project-access';
import { projectReadView } from './project-read-view';
import { artifactReaderOf } from './artifact-access';
import { ReviewError, hidden, type ReviewProject } from '../review-v2-evidence';
import { reviewInbox, type ReviewScope } from '../review-v2-inbox';

export async function reviewScope(c: Context<AppEnv>, loaded: ReviewProject): Promise<ReviewScope> {
  const { row, userId } = loaded;
  if (!resolveFeatureFlag(row.metadata, 'review_v2')) throw new ReviewError(403, 'Review inbox disabled');
  const can = (action: string) => projectCapabilityAllowed(c, userId, row.accountId, row.projectId, action);
  if (!await can(PROJECT_ACTIONS.PROJECT_REVIEW_READ)) throw hidden();
  // Output evidence always names a git commit. Access to a current folder alone
  // does not grant history. Keep unrelated questions available without file read.
  async function canReadHistory() {
    try {
      const read = await assertConfigRead(c, row.accountId, row.projectId, { row, paths: [], readAtHead: async () => false });
      return read.fileRead;
    } catch (error) {
      if (error instanceof HTTPException && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }
  const [view, caller, canAct, canReadFiles] = await Promise.all([
    projectReadView(c, loaded), approvalCallerOf(c, loaded, row.projectId),
    can(PROJECT_ACTIONS.PROJECT_REVIEW_ACT), canReadHistory(),
  ]);
  let viewer: ReturnType<typeof artifactReaderOf> | undefined;
  return { loaded, view, caller, canAct, canReadFiles, readViewer: () => viewer ??= artifactReaderOf(c, row.projectId) };
}

export async function reviewResponse<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ReviewError) {
      throw new HTTPException(error.status, { res: Response.json({ error: error.message }, { status: error.status }) });
    }
    throw error;
  }
}

export async function accountReviewInbox(c: Context<AppEnv>, accountId: string, projectIds: string[]) {
  const scopes = await mapWithConcurrency(projectIds, 4, async projectId => {
    try {
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (loaded?.row.accountId === accountId) return await reviewScope(c, loaded);
    } catch (error) {
      if (!(error instanceof HTTPException || error instanceof ReviewError) || ![403, 404].includes(error.status)) throw error;
    }
    return null;
  });
  const accessible = scopes.filter(scope => scope !== null);
  return accessible.length ? reviewResponse(() => reviewInbox(accessible, c.req.query())) : null;
}
