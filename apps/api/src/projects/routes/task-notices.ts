// `POST /:workspaceId/sessions/:sessionId/task-notices`: a session's own box
// wakes its session (a background job finished, a Monitor saw an event).
// Called only by the session's daemon with its session sandbox credential
// (`KORTIX_TOKEN`); the auth middleware pins the token's project to the URL's,
// this file pins its session. Logic: `../task-notice.ts`.
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { isSessionSandboxCredential } from '../../middleware/session-sandbox-credential';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { projectsApp } from '../lib/app';
import { postTaskNotice } from '../task-notice';

const params = z.object({ workspaceId: z.string().uuid(), sessionId: z.string().min(1).max(128) });
const body = z.object({
  /** Model-facing text, written by the box. */
  text: z.string().min(1).max(16_000),
  /** The box's idempotency key (`monitor:<id>:<seq>`); a repeat is `deduped`. */
  key: z.string().min(1).max(200),
}).strict();

/** The caller is this session's own box: its session sandbox credential, bound to `sessionId`. */
const isOwnBox = (c: Context, sessionId: string) =>
  isSessionSandboxCredential(c) && c.get('sessionId') === sessionId && Boolean(c.get('accountId'));

export function registerTaskNoticesRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/sessions/{sessionId}/task-notices', tags: ['sessions'],
    operationId: 'sessions.task_notices.create',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    summary: 'Wake a session from its own box with a task notice',
    description:
      'The session sandbox credential of `:sessionId` only. `text` reaches the model as a platform notice: ' +
      'coalesced with the session\'s other waiting notices, read by a running turn at its next step, else a new turn, waking a stopped box. ' +
      '`key` is the box\'s idempotency key: a repeat answers `deduped: true` and adds nothing.',
    ...auth,
    request: { params, body: { required: true, content: { 'application/json': { schema: body } } } },
    responses: { 202: json(z.object({ deduped: z.boolean() }), 'Queued, or a repeat of a queued key'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { sessionId } = c.req.valid('param');
    if (!isOwnBox(c, sessionId)) return c.json({ error: "Only the session's own box posts its task notices", code: 'not_this_session' }, 403);
    const { text, key } = c.req.valid('json');
    const result = await postTaskNotice({
      projectId: workspaceIdParam(c),
      accountId: c.get('accountId') as string,
      sessionId,
      // The person the session token acts for, as `peer-messages` reads it.
      actorUserId: (c.get('userId') as string | undefined) || null,
      text,
      key,
    });
    if (!result) return c.json({ error: 'Session not found' }, 404);
    return c.json(result, 202);
  });
}
