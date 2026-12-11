/**
 * Bots: `/v1/workspaces/:workspaceId/bots/*`, legacy `/v1/projects/:workspaceId/bots/*` (project flag `kortix_bot`).
 *
 * v1, Bots = Agents: a Bot is a primary agent of kortix.yaml (`primary: true`),
 * My Kortix first. `bot_id` is the agent slug. The routes build a `BotActor`
 * from the credential and hand plain values to
 * `projects/lib/agent-bots/service.ts`, which owns every rule. A session-bound
 * credential carries its session (`sessionId`): only that kind writes a task
 * plan, and never configures a Bot.
 *
 * Bot tasks (`/bot-tasks`, `/bots/:botId/tasks`): projects/lib/agent-bots/tasks.ts.
 *
 * Wire contract: @kortix/api-contract bots.ts. Errors: `404 bot_not_found`,
 * `403 bot_forbidden`, `400 bot_invalid`, `409 bot_exists`, body
 * `{ error, code }`. A store refusal (a read-only config, a conflict, a failed
 * session create) passes through with its own status and body. The v0 routes
 * with no v1 meaning (archive, inbox, channels, members, iMessage) answer
 * `410 bot_route_retired`. Flag off: `403 feature_disabled` on every route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  BOT_TASK_LIMITS,
  BotChatSchema,
  BotCreateInputSchema,
  BotListResponseSchema,
  BotRunListResponseSchema,
  BotRunPlanBodySchema,
  BotRunSchema,
  BotSchema,
  BotTaskCreateInputSchema,
  BotTaskDetailSchema,
  BotTaskListResponseSchema,
  BotTaskSchema,
  BotTaskUpdateInputSchema,
  BotTaskViewSchema,
  BotUpdateInputSchema,
} from '@kortix/api-contract';
import { canonicalAgentName } from '@kortix/shared';
import type { Context } from 'hono';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { mayWriteConfigPath } from '../../iam/path-access';
import { analyticsSource } from '../../middleware/analytics-source';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { auth, errors, json, lenientBody, queryText } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import type { ProjectRow } from '../lib/serializers';
import * as bots from '../lib/agent-bots/service';
import * as botTasks from '../lib/agent-bots/tasks';
import { visibleAskSessionIds } from '../lib/ask-visibility';
import { needsYouCallerOf } from '../lib/http-needs-you-caller';
import { needsYouByBot } from '../lib/needs-you/service';
import { personUserId } from './session-watch';
import { AgentBotError, AgentBotPassthroughError, type BotActor } from '../lib/agent-bots/types';

type BotContextC = Context<AppEnv>;

const projectParams = z.object({ workspaceId: z.string() });
const botParams = projectParams.extend({ botId: z.string() });
const BOT_ERRORS = errors(400, 403, 404);

interface Scope {
  project: ProjectRow;
  actor: BotActor;
  /** The person's own credential (`personUserId`): only a person's create counts as `prompt_sent`. */
  person: boolean;
}

/** The project, the flag, and who calls. A Response when the request ends here. */
async function scopeOf(c: BotContextC): Promise<Scope | Response> {
  const projectId = workspaceIdParam(c) ?? '';
  const loaded = await loadProjectForUser(c, projectId, 'session');
  if (!loaded) return c.json({ error: 'Not found', code: 'bot_not_found' }, 404);
  const gate = requireFeatureFlag(c, loaded.row.metadata, 'kortix_bot');
  if (gate) return gate;
  const bound = callerKortixSessionId(c);
  const sessionId = isProjectSessionPrincipal(c) && bound ? bound : null;
  const mayWriteAgents = await mayWriteConfigPath('agents', (action) => projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, action));
  let byBot: Promise<Readonly<Record<string, number>>> | null = null;
  // Read once, and only by the reads that show counts: the same items the Needs you feed lists.
  const needsYouByBotOf = () => (byBot ??= needsYouCallerOf(c, loaded).then((caller) => needsYouByBot(loaded.row, { ...caller, actor: loaded.actor })));
  const visibility = { callerSessionId: (c.get('sessionId') as string | undefined) ?? null, boundCredentialSessionId: bound };
  const visibleSessions = (ids: readonly string[]) => visibleAskSessionIds(loaded, ids, visibility);
  return {
    project: loaded.row,
    actor: { userId: loaded.userId, iam: loaded.actor, mayWriteAgents, sessionId, sessionBound: bound !== null, needsYouByBot: needsYouByBotOf, visibleSessions },
    person: personUserId(c, loaded) !== null,
  };
}

async function parseBody<T>(c: BotContextC, schema: z.ZodType<T>): Promise<T | Response> {
  const raw = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`);
  return c.json({ error: `The request body is invalid. ${issues.join('; ')}`, code: 'bot_invalid' }, 400);
}

function failure(c: BotContextC, error: unknown): Response {
  if (error instanceof AgentBotError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof AgentBotPassthroughError) return c.json(error.body, error.status as 503);
  throw error;
}

/**
 * Mount a handler: scope, then `fn`, with an `AgentBotError` answered as its
 * body. The route's typed-response check cannot follow a shared helper's
 * Response, so it is skipped here (as in routes/goals.ts).
 */
function handler(fn: (c: BotContextC, scope: Scope) => Promise<Response>): never {
  return (async (c: BotContextC) => {
    const scope = await scopeOf(c);
    if (scope instanceof Response) return scope;
    try {
      return await fn(c, scope);
    } catch (error) {
      return failure(c, error);
    }
  }) as never;
}

const param = (c: BotContextC, name: string) => c.req.param(name) ?? '';

/** The v0 routes with no v1 meaning: `410 bot_route_retired` with the flag on, `403 feature_disabled` with it off. */
const RETIRED_ROUTES: ReadonlyArray<{ method: 'get' | 'post' | 'put' | 'delete'; path: string; operationId: string; summary: string }> = [
  { method: 'post', path: '/{workspaceId}/bots/{botId}/archive', operationId: 'bots.archive', summary: 'Archive a Bot (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/unarchive', operationId: 'bots.unarchive', summary: 'Unarchive a Bot (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/inbox', operationId: 'bots.inbox.list', summary: "List a Bot's inbox (retired)" },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/inbox', operationId: 'bots.inbox.create', summary: 'Raise an inbox item (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/inbox/{itemId}/resolve', operationId: 'bots.inbox.resolve', summary: 'Answer an inbox item (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/channels', operationId: 'bots.channels.list', summary: "List a Bot's channels (retired)" },
  { method: 'put', path: '/{workspaceId}/bots/{botId}/channels/{spaceId}', operationId: 'bots.channels.set', summary: 'Add a Bot to a channel (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/channels/{spaceId}', operationId: 'bots.channels.remove', summary: 'Remove a Bot from a channel (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/members', operationId: 'bots.members.list', summary: 'List the members of a Bot (retired)' },
  { method: 'put', path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}', operationId: 'bots.members.set', summary: 'Share a Bot (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/members/{principalType}/{principalId}', operationId: 'bots.members.remove', summary: 'Stop sharing a Bot (retired)' },
  { method: 'post', path: '/{workspaceId}/bots/{botId}/imessage/pairing', operationId: 'bots.imessage.pairing.create', summary: 'Issue an iMessage pairing code (retired)' },
  { method: 'get', path: '/{workspaceId}/bots/{botId}/imessage/handles', operationId: 'bots.imessage.handles.list', summary: 'List paired iMessage numbers (retired)' },
  { method: 'delete', path: '/{workspaceId}/bots/{botId}/imessage/handles/{handle}', operationId: 'bots.imessage.handles.remove', summary: 'Unpair an iMessage number (retired)' },
];

/** The path parameters a retired route's path names, all strings. */
function retiredParams(path: string) {
  const names = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
  return z.object(Object.fromEntries(names.map((name) => [name, z.string()])));
}

function registerRetiredBotRoutes(): void {
  for (const route of RETIRED_ROUTES) {
    projectsApp.openapi(
      createRoute({
        method: route.method,
        path: route.path,
        operationId: route.operationId,
        'x-kortix-action': 'project.read',
        'x-kortix-exposure': 'human',
        tags: ['bots'],
        deprecated: true,
        summary: route.summary,
        description: 'Retired with Bots v1 (Bots are agents). Answers `410 bot_route_retired`. Flag `kortix_bot`; off: `403 feature_disabled`.',
        ...auth,
        request: { params: retiredParams(route.path) },
        responses: { ...errors(403, 404, 410) },
      }),
      handler(async (c) => c.json({ error: 'This Bot route is retired: a Bot is an agent now.', code: 'bot_route_retired' }, 410)),
    );
  }
}

function registerBotReadRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots',
      operationId: 'bots.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'List the Bots the caller can use',
      description:
        'The primary agents of the workspace the caller may use or configure, My Kortix first, then in kortix.yaml order. `?archived=1` adds the disabled ' +
        'agents the caller may configure. Flag `kortix_bot`.',
      ...auth,
      request: { params: projectParams, query: z.object({ archived: z.string().optional() }) },
      responses: { 200: json(BotListResponseSchema, 'The Bots'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const archived = ['1', 'true'].includes(c.req.query('archived') ?? '');
      return c.json({ bots: await bots.listAgentBots(scope.project, scope.actor, { archived }) }, 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}',
      operationId: 'bots.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Read one Bot',
      description: "The Bot (`botId` = the agent slug) with the caller's rights (`access`), status and chat facts. Flag `kortix_bot`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await bots.getAgentBot(scope.project, scope.actor, param(c, 'botId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bots/{botId}/runs',
      operationId: 'bots.runs.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the working sessions of the caller's chat with a Bot",
      description: "The child runs of the caller's chat with the Bot, newest first, at most 200. Flag `kortix_bot`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotRunListResponseSchema, 'The runs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json({ runs: await bots.listAgentBotRuns(scope.project, scope.actor, param(c, 'botId')) }, 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-runs',
      operationId: 'bots.runs.all',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the working sessions of all the caller's Bot chats",
      description: "The child runs of every chat of the caller in the workspace, started in the last 30 days, newest first, at most 200. Flag `kortix_bot`.",
      ...auth,
      request: { params: projectParams },
      responses: { 200: json(BotRunListResponseSchema, 'The runs'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json({ runs: await bots.listAllAgentBotRuns(scope.project, scope.actor) }, 200)),
  );
}

function registerBotWriteRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots',
      operationId: 'bots.create',
      // Any member creates a Personal Bot; a Team Bot needs project.agent.write (the service checks).
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Create a Bot',
      description:
        'A new primary agent in kortix.yaml, its slug from the name. `visibility: private` (default, Personal): any member; the agent is granted to the ' +
        'caller only. `workspace` (Team): needs `project.agent.write`; the agent is granted to the whole workspace. `409 bot_exists` when another write ' +
        'took the slug first. Flag `kortix_bot`.',
      ...auth,
      request: { params: projectParams, body: { content: { 'application/json': { schema: lenientBody(BotCreateInputSchema.shape) } } } },
      responses: { 201: json(BotSchema, 'The Bot'), ...BOT_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotCreateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.createAgentBot(scope.project, scope.actor, body), 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/bots/{botId}',
      operationId: 'bots.update',
      // The Personal Bot's owner configures it without project.agent.write (the service checks).
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Change a Bot',
      description:
        'Needs `configure` (the Personal Bot owner, or `project.agent.write`). `name`, `description`, `instructions`, `model` and `color` change the ' +
        "agent's kortix.yaml block; `visibility` changes its grants (`workspace` needs `project.agent.write`); `drive_enabled` and `capabilities` " +
        'change its profile. My Kortix takes only `drive_enabled` and `capabilities`. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotUpdateInputSchema.shape) } } } },
      responses: { 200: json(BotSchema, 'The Bot'), ...BOT_ERRORS, ...errors(409) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotUpdateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await bots.updateAgentBot(scope.project, scope.actor, param(c, 'botId'), body), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/chat',
      operationId: 'bots.chat.open',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Get or create the caller's chat with a Bot",
      description:
        "Needs `use`. The caller's one-to-one chat with the Bot and the session it continues, created on the first call. A session that is gone, " +
        'failed, runs an old Bot identity or no longer restores with its model view is replaced (`generation` + 1); older sessions are in ' +
        "`previous_session_ids`. When the session cannot be created, the create error's status and body pass through. Flag `kortix_bot`.",
      ...auth,
      request: { params: botParams },
      responses: { 200: json(BotChatSchema, 'The chat'), ...BOT_ERRORS, ...errors(503) },
    }),
    handler(async (c, scope) => c.json(await bots.openAgentBotChat(scope.project, scope.actor, param(c, 'botId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/read',
      operationId: 'bots.chat.read',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: "Mark the caller's chat with a Bot read",
      description: "Sets the chat's read time to now: `unread` turns false until the Bot writes again. Flag `kortix_bot`.",
      ...auth,
      request: { params: botParams },
      responses: { 204: { description: 'Marked read' }, ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      await bots.markAgentBotRead(scope.project, scope.actor, param(c, 'botId'));
      return c.body(null, 204);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/sessions/{sessionId}/plan',
      operationId: 'bots.runs.plan.set',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "Set a Bot task's plan",
      description:
        "The task's session sends its whole plan, replacing the last one: at most 12 steps, each a title and `pending`, `in_progress` or `completed`. " +
        "Only the task's own session token: `403` for any other caller, `404` when the session is no task of a Bot. Flag `kortix_bot`.",
      ...auth,
      request: {
        params: projectParams.extend({ sessionId: z.string().min(1).max(128) }),
        body: { content: { 'application/json': { schema: BotRunPlanBodySchema } }, required: true },
      },
      responses: { 200: json(BotRunSchema, 'The task with its plan'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotRunPlanBodySchema);
      if (body instanceof Response) return body;
      return c.json(await bots.setAgentBotRunPlan(scope.project, scope.actor, param(c, 'sessionId'), body.steps), 200);
    }),
  );
}

const taskParams = projectParams.extend({ taskId: z.string() });
/** The Bot slug a `?bot=` filter names; a longer value is no slug. */
const BOT_SLUG_MAX = 64;

/**
 * Bot tasks (`BOT_TASK_ROUTES`): the caller's tasks, derived status on every read. Errors:
 * `404 bot_task_not_found` (no such task, or another person's), `409 bot_task_limit` (`retry_at`),
 * `409 bot_task_exists`, `400 bot_invalid`, `404 bot_not_found`, `403 bot_forbidden`.
 */
function registerBotTaskRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-tasks',
      operationId: 'bots.tasks.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: "List the caller's Bot tasks",
      description:
        "The caller's tasks with every Bot they may use, newest update first, at most 200, each with its derived `status`. `view=open` (default): " +
        'every task not done or archived. `view=scheduled`: the open tasks with an active reminder, and the active reminders the Bot chat sessions ' +
        'hold themselves (`kind: reminder`). `view=done`: tasks marked done in the last 30 days. `counts` covers the 200 open tasks updated last. A Bot chat ' +
        'session reads its own chat only. Flag `kortix_bot`.',
      ...auth,
      request: {
        params: projectParams,
        query: z.object({
          bot: queryText('Only the tasks of this Bot (an agent slug).'),
          view: queryText('open (default), scheduled or done.'),
          limit: queryText(`At most this many tasks, 1-${BOT_TASK_LIMITS.list_max}. Default ${BOT_TASK_LIMITS.list_max}.`),
        }),
      },
      responses: { 200: json(BotTaskListResponseSchema, 'The tasks'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const view = BotTaskViewSchema.safeParse(c.req.query('view') || 'open');
      const rawLimit = c.req.query('limit');
      const limit = rawLimit === undefined || rawLimit === '' ? BOT_TASK_LIMITS.list_max : Number(rawLimit);
      const rawBot = c.req.query('bot')?.trim() || null;
      if (!view.success) return c.json({ error: 'view is open, scheduled or done.', code: 'bot_invalid' }, 400);
      if (!Number.isInteger(limit) || limit < 1 || limit > BOT_TASK_LIMITS.list_max) {
        return c.json({ error: `limit is a whole number from 1 to ${BOT_TASK_LIMITS.list_max}.`, code: 'bot_invalid' }, 400);
      }
      if (rawBot && rawBot.length > BOT_SLUG_MAX) return c.json({ error: 'bot is not an agent slug.', code: 'bot_invalid' }, 400);
      const bot = rawBot ? canonicalAgentName(rawBot) : null;
      return c.json(await botTasks.listBotTasks(scope.project, scope.actor, { bot, view: view.data, limit }), 200);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/bot-tasks/{taskId}',
      operationId: 'bots.tasks.get',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'Read one of the caller\'s Bot tasks',
      description:
        "The task with its full report, outputs, its session's active reminders and the ids of its open asks. Opening a task never starts its " +
        "session's box. `404 bot_task_not_found` for another person's task. Flag `kortix_bot`.",
      ...auth,
      request: { params: taskParams },
      responses: { 200: json(BotTaskDetailSchema, 'The task'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => c.json(await botTasks.getBotTask(scope.project, scope.actor, param(c, 'taskId')), 200)),
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/bots/{botId}/tasks',
      operationId: 'bots.tasks.create',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Add a task for a Bot',
      description:
        "Needs `use`; a person only. The task starts at once in its own session, a background child of the caller's chat with the Bot " +
        '(created when needed). `task_id` is generated by the client: repeating it returns the same task. `409 bot_task_limit` with `retry_at` ' +
        'when the chat started too many sessions; `409 bot_task_exists` when the id names a task of another chat. Flag `kortix_bot`.',
      ...auth,
      request: { params: botParams, body: { content: { 'application/json': { schema: lenientBody(BotTaskCreateInputSchema.shape) } } } },
      responses: { 201: json(BotTaskSchema, 'The task'), ...BOT_ERRORS, ...errors(409, 503) },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotTaskCreateInputSchema);
      if (body instanceof Response) return body;
      const promptEvent = scope.person ? { source: analyticsSource(c) } : null;
      return c.json(await botTasks.createAgentChatTask(scope.project, scope.actor, param(c, 'botId'), body, {}, promptEvent), 201);
    }),
  );

  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/bot-tasks/{taskId}',
      operationId: 'bots.tasks.update',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'human',
      tags: ['bots'],
      summary: 'Rename, close or re-open a Bot task',
      description:
        'The task owner only (a person). `title` renames it. `state: done` (Mark as done) and `archived` close it and switch off the active ' +
        "reminders of its session; `started` re-opens it without a new turn. `404 bot_task_not_found` for another person's task. Flag `kortix_bot`.",
      ...auth,
      request: { params: taskParams, body: { content: { 'application/json': { schema: lenientBody(BotTaskUpdateInputSchema.shape) } } } },
      responses: { 200: json(BotTaskSchema, 'The task'), ...BOT_ERRORS },
    }),
    handler(async (c, scope) => {
      const body = await parseBody(c, BotTaskUpdateInputSchema);
      if (body instanceof Response) return body;
      return c.json(await botTasks.updateBotTask(scope.project, scope.actor, param(c, 'taskId'), body), 200);
    }),
  );
}

export function registerBotRoutes(): void {
  registerBotReadRoutes();
  registerBotWriteRoutes();
  registerBotTaskRoutes();
  registerRetiredBotRoutes();
}
