import { createRoute, z } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auth, errors, json } from '../../openapi';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { ACCOUNT_ACTIONS } from '../../iam/actions';
import { actorOf } from '../../iam/actor';
import { assertAuthorized } from '../../iam/authorize';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { accountReviewInbox } from '../../projects/surface';
import { db } from '../../shared/db';
import { accountIdParam } from '../../shared/route-params';
import { projectsView } from '../../workspaces/rows';
import { AccountIdParam, accountsRouter, getMembership } from './app';

export function registerAccountReviewInbox() {
  accountsRouter.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/review/inbox', operationId: 'account.review.inbox',
    'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_READ, 'x-kortix-exposure': 'agent',
    tags: ['accounts'], summary: 'Review decisions across accessible projects', ...auth,
    request: { params: AccountIdParam },
    responses: { 200: json(z.object({}).passthrough(), 'Authorized inbox page'), ...errors(400,403,404) },
  }), async c => {
    const accountId = accountIdParam(c);
    const userId = c.get('userId');
    if (callerKortixSessionId(c) || !userId || !await getMembership(userId, accountId))
      return c.json({ error: 'Not found' }, 404);
    await assertAuthorized(await actorOf(c, accountId), ACCOUNT_ACTIONS.ACCOUNT_READ);
    const candidates = await db.select({ id: projectsView.projectId, metadata: projectsView.metadata })
      .from(projectsView).where(eq(projectsView.accountId, accountId));
    const ids = candidates.filter(project => resolveFeatureFlag(project.metadata, 'review_v2')).map(project => project.id);
    const page = await accountReviewInbox(c, accountId, ids);
    if (!page) return c.json({ error: 'Not found' }, 404);
    return c.json(page, 200);
  });
}
