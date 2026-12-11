/**
 * Bots v1 — a Bot is a primary agent of kortix.yaml (`primary: true`), behind
 * `kortix_bot`. Spec: tests/spec/end-to-end.md § 7a4. Source of truth:
 * apps/api/src/projects/routes/bots.ts + projects/lib/agent-bots/; wire
 * contract @kortix/api-contract bots.ts.
 *
 * The local profile has no sandbox and no model, so a Bot chat's session
 * cannot be created here: `POST /bots/:id/chat` passes the create's own error
 * through, and the chat row exists with no session. The runs and the task plan
 * are proven on a chat seeded with minted sessions (`agent_chats`,
 * `agent_chat_runs`). The concurrent-open rule (one session for two opens)
 * is proven against real Postgres in
 * `apps/api/src/__tests__/integration-agent-bots.test.ts`.
 */
import {
  BotListResponseSchema,
  BotRunListResponseSchema,
  BotRunSchema,
  BotSchema,
  BotTaskDetailSchema,
  BotTaskListResponseSchema,
  BotTaskSchema,
  type Bot,
  type BotListResponse,
  type BotRunListResponse,
  type BotTaskListResponse,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { waitFor } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';

const ROUTES = [
  'GET /v1/projects/:projectId/bots',
  'POST /v1/projects/:projectId/bots',
  'GET /v1/projects/:projectId/bots/:botId',
  'PATCH /v1/projects/:projectId/bots/:botId',
  'POST /v1/projects/:projectId/bots/:botId/chat',
  'POST /v1/projects/:projectId/bots/:botId/read',
  'GET /v1/projects/:projectId/bots/:botId/runs',
  'GET /v1/projects/:projectId/bot-runs',
  'PUT /v1/projects/:projectId/sessions/:sessionId/plan',
  'POST /v1/projects/:projectId/bots/:botId/tasks',
  'GET /v1/projects/:projectId/bot-tasks',
  'GET /v1/projects/:projectId/bot-tasks/:taskId',
  'PATCH /v1/projects/:projectId/bot-tasks/:taskId',
  'POST /v1/projects/:projectId/resource-grants',
  'PATCH /v1/projects/:projectId/features',
];
const RETIRED_ROUTES = [
  'POST /v1/projects/:projectId/bots/:botId/archive',
  'POST /v1/projects/:projectId/bots/:botId/unarchive',
  'GET /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox/:itemId/resolve',
  'GET /v1/projects/:projectId/bots/:botId/channels',
  'PUT /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'DELETE /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'GET /v1/projects/:projectId/bots/:botId/members',
  'PUT /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'DELETE /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'POST /v1/projects/:projectId/bots/:botId/imessage/pairing',
  'GET /v1/projects/:projectId/bots/:botId/imessage/handles',
  'DELETE /v1/projects/:projectId/bots/:botId/imessage/handles/:handle',
  'PATCH /v1/projects/:projectId/features',
];
const BOTS = '/v1/workspaces/:projectId/bots';
const BOT = `${BOTS}/:botId`;
const ALL_RUNS = '/v1/workspaces/:projectId/bot-runs';
const PLAN = '/v1/workspaces/:projectId/sessions/:sessionId/plan';
const TASKS = '/v1/workspaces/:projectId/bot-tasks';
const TASK = `${TASKS}/:taskId`;
const BOT_TASKS = `${BOT}/tasks`;

const MANIFEST = [
  'project:',
  '  name: ke2e-bots',
  'default_agent: helper',
  'agents:',
  '  ledger:',
  '    title: Ledger',
  '    description: Keeps the books.',
  '    primary: true',
  '    prompt: You keep the books.',
  '    tools: "*"',
  '  helper:',
  '    prompt: You help.',
  '    kortix_permissions: all',
  '',
].join('\n');

flow('BOT-1', flowMeta('spaces', ROUTES, { timeoutMs: 180_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  await world.writeManifest(MANIFEST, 'ke2e: bots v1 agents');
  const params = { projectId: project.id };
  const ledger = { ...params, botId: 'ledger' };
  const chatIds: string[] = [];
  try {
    await ctx.step('with kortix_bot off (the default), GET /bots and POST /bots → 403 feature_disabled', async () => {
      (await world.owner.get(BOTS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.post(BOTS, { name: 'Off' }, { params })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.get(TASKS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.get(TASK, { params: { ...params, taskId: crypto.randomUUID() } })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.post(BOT_TASKS, { task_id: crypto.randomUUID(), title: 'Off' }, { params: ledger })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.patch(TASK, { state: 'done' }, { params: { ...params, taskId: crypto.randomUUID() } })).status(403).body().has('$.code', 'feature_disabled');
    });

    await ctx.step('an anonymous caller → 401', async () => {
      (await ctx.client.as(ctx.P.ANON).get(BOTS, { params })).status(401);
    });

    await world.setFeature('kortix_bot', true);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    await ctx.step('the owner lists the primary agent only (the non-primary default agent is no Bot), with configure', async () => {
      const res = await waitFor(() => world.owner.get(BOTS, { params }), {
        until: (r) => r.statusCode === 200 && r.json<BotListResponse>().bots.some((bot) => bot.bot_id === 'ledger'),
        timeoutMs: 30_000,
        intervalMs: 1_000,
        description: 'the roster lists ledger',
      });
      res.body().schema(BotListResponseSchema);
      const ids = res.json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (ids.includes('helper')) throw new Error(`a non-primary agent listed: ${ids.join(',')}`);
      (await world.owner.get(BOT, { params: ledger }))
        .status(200).body().schema(BotSchema)
        .has('$.agent_name', 'ledger').has('$.name', 'Ledger').has('$.instructions', 'You keep the books.')
        .has('$.access.configure', true).has('$.drive_path', '/Agents/ledger').has('$.blocked_connectors', []);
      (await world.owner.get(BOT, { params: { ...params, botId: 'helper' } })).status(404).body().has('$.code', 'bot_not_found');
    });

    await ctx.step('a member with no grant on the agent: GET and chat → 404 bot_not_found; with a grant: use, no configure', async () => {
      (await asMember.get(BOT, { params: ledger })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.post(`${BOT}/chat`, {}, { params: ledger })).status(404).body().has('$.code', 'bot_not_found');
      await world.grantRun('ledger', member);
      await waitFor(() => asMember.get(BOT, { params: ledger }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
      (await asMember.get(BOT, { params: ledger }))
        .status(200).body().has('$.access.use', true).has('$.access.configure', false).has('$.access.share', false);
      (await asMember.patch(BOT, { description: 'x' }, { params: ledger })).status(403).body().has('$.code', 'bot_forbidden');
    });

    let personal = {} as Bot;
    await ctx.step('the member creates a Personal Bot → 201, owner = the member; a Team Bot → 403 bot_forbidden', async () => {
      const res = await asMember.post(BOTS, { name: ' Notes Keeper ', description: 'Takes notes.' }, { params });
      res.status(201).body().schema(BotSchema)
        .has('$.bot_id', 'notes-keeper').has('$.name', 'Notes Keeper').has('$.owner_user_id', member.userId!)
        .has('$.personal', true).has('$.visibility', 'private').has('$.access.configure', true);
      personal = res.json<Bot>();
      (await asMember.post(BOTS, { name: 'Team desk', visibility: 'workspace' }, { params })).status(403).body().has('$.code', 'bot_forbidden');
      (await asMember.post(BOTS, { name: '   ' }, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step('the owner creates a Team Bot → 201 workspace, no owner; the member sees it with use', async () => {
      const res = await world.owner.post(BOTS, { name: 'Team desk', visibility: 'workspace' }, { params });
      res.status(201).body().schema(BotSchema).has('$.bot_id', 'team-desk').has('$.visibility', 'workspace').has('$.owner_user_id', '');
      await waitFor(() => asMember.get(BOT, { params: { ...params, botId: 'team-desk' } }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
    });

    await ctx.step('PATCH by the Personal owner: the profile switches → 200; the owner (agent writer) may too', async () => {
      const p = { ...params, botId: personal.bot_id };
      await waitFor(() => asMember.get(BOT, { params: p }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
      (await asMember.patch(BOT, { drive_enabled: false, capabilities: [] }, { params: p }))
        .status(200).body().schema(BotSchema).has('$.drive_enabled', false).has('$.capabilities_limited', true);
      (await world.owner.patch(BOT, { drive_enabled: true }, { params: p })).status(200).body().has('$.drive_enabled', true);
    });

    await ctx.step('POST /chat: the local profile cannot create the session, so the create error passes through; the chat row exists with no session', async () => {
      const res = await asMember.post(`${BOT}/chat`, {}, { params: ledger });
      if (res.statusCode < 400) throw new Error(`chat create answered ${res.statusCode} with no sandbox`);
      const { rows } = await world.db.query<{ chat_id: string; current_session_id: string | null; generation: number }>(
        'SELECT chat_id, current_session_id, generation FROM kortix.agent_chats WHERE project_id = $1 AND agent_name = $2 AND user_id = $3',
        [project.id, 'ledger', member.userId],
      );
      if (rows.length !== 1 || rows[0]!.current_session_id !== null || rows[0]!.generation !== 0) throw new Error(`chat row ${JSON.stringify(rows)}`);
      chatIds.push(rows[0]!.chat_id);
    });

    await ctx.step('POST /read → 204 and the chat is read', async () => {
      (await asMember.post(`${BOT}/read`, {}, { params: ledger })).status(204);
      const { rows } = await world.db.query<{ last_read_at: Date | null }>('SELECT last_read_at FROM kortix.agent_chats WHERE chat_id = $1', [chatIds[0]]);
      if (!rows[0]?.last_read_at) throw new Error('last_read_at not set');
    });

    // A seeded chat: the local profile cannot create its sessions.
    const chatSession = await world.mintAgentSession({ agent: 'ledger', launcher: member });
    const task = await world.mintAgentSession({ agent: 'ledger', launcher: member });
    await world.db.query('UPDATE kortix.agent_chats SET current_session_id = $2, generation = 1 WHERE chat_id = $1', [chatIds[0], chatSession.sessionId]);
    await world.db.query(
      "INSERT INTO kortix.agent_chat_runs (chat_id, session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, 'chat', $3, 'Chat with Ledger')",
      [chatIds[0], chatSession.sessionId, member.userId],
    );
    await world.db.query(
      "INSERT INTO kortix.agent_chat_runs (chat_id, session_id, parent_session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, $3, 'child', $4, 'Total the invoices.')",
      [chatIds[0], task.sessionId, chatSession.sessionId, member.userId],
    );

    await ctx.step('runs: the child run lists for the Bot and in /bot-runs; the Bot reads working', async () => {
      const runs = (await asMember.get(`${BOT}/runs`, { params: ledger })).status(200);
      runs.body().schema(BotRunListResponseSchema);
      const list = runs.json<BotRunListResponse>().runs;
      if (list.length !== 1 || list[0]!.session_id !== task.sessionId || list[0]!.bot_id !== 'ledger' || list[0]!.trigger !== 'child') {
        throw new Error(`runs ${JSON.stringify(list)}`);
      }
      const all = (await asMember.get(ALL_RUNS, { params })).status(200).json<BotRunListResponse>().runs;
      if (all.map((run) => run.session_id).join(',') !== task.sessionId) throw new Error(`all runs ${JSON.stringify(all)}`);
      (await world.owner.get(ALL_RUNS, { params })).status(200).body().has('$.runs', []);
      (await asMember.get(BOT, { params: ledger })).status(200).body().has('$.working_count', 1).has('$.sessions_count', 1).has('$.status', 'working');
    });

    const steps = [
      { title: 'Read the invoices', status: 'completed' },
      { title: 'Total them', status: 'in_progress' },
    ];
    await ctx.step("task plan: a person's token → 403 bot_forbidden; another session's token → 403; the task's own token → 200 with the steps", async () => {
      const tp = { ...params, sessionId: task.sessionId };
      (await asMember.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
      (await chatSession.client.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
      (await task.client.put(PLAN, { steps: 'x' }, { params: tp })).status(400);
      (await task.client.put(PLAN, { steps }, { params: tp }))
        .status(200).body().schema(BotRunSchema).has('$.session_id', task.sessionId).has('$.bot_id', 'ledger').has('$.steps', steps);
    });

    await ctx.step("task plan: the chat session's own token on its own path → 404 bot_not_found (a chat is no task)", async () => {
      (await chatSession.client.put(PLAN, { steps }, { params: { ...params, sessionId: chatSession.sessionId } })).status(404).body().has('$.code', 'bot_not_found');
    });

    // Bot tasks. The local profile cannot create a task's session, so a fresh create's error passes
    // through and keeps no row; the seeded row stands in for a create whose session came up.
    await ctx.step('POST /bots/ledger/tasks: a fresh task_id → the session create error passes through and no task row stays; bad input → 400', async () => {
      const fresh = crypto.randomUUID();
      const res = await asMember.post(BOT_TASKS, { task_id: fresh, title: 'Pay the rent' }, { params: ledger });
      if (res.statusCode < 400) throw new Error(`task create answered ${res.statusCode} with no sandbox`);
      const { rows } = await world.db.query('SELECT 1 FROM kortix.agent_chat_tasks WHERE task_id = $1', [fresh]);
      if (rows.length !== 0) throw new Error('a task row stayed after a failed session create');
      (await asMember.post(BOT_TASKS, { task_id: 'not-a-uuid', title: 'x' }, { params: ledger })).status(400);
      (await asMember.post(BOT_TASKS, { task_id: crypto.randomUUID(), title: '   ' }, { params: ledger })).status(400);
    });

    const taskId = crypto.randomUUID();
    const { rows: taskRuns } = await world.db.query<{ run_id: string }>('SELECT run_id FROM kortix.agent_chat_runs WHERE session_id = $1', [task.sessionId]);
    await world.db.query(
      "INSERT INTO kortix.agent_chat_tasks (task_id, chat_id, title, brief, state, origin, session_id, run_id, started_at) VALUES ($1, $2, 'Total the invoices', 'Total the invoices of March.', 'started', 'person', $3, $4, now())",
      [taskId, chatIds[0], task.sessionId, taskRuns[0]!.run_id],
    );
    const tp = { ...params, taskId };

    await ctx.step('POST /bots/ledger/tasks with the client task_id → 201 the task; a repeat → 201 the same row, one row in the table', async () => {
      for (let i = 0; i < 2; i++) {
        (await asMember.post(BOT_TASKS, { task_id: taskId, title: 'Total the invoices' }, { params: ledger }))
          .status(201).body().schema(BotTaskSchema)
          .has('$.kind', 'task').has('$.task_id', taskId).has('$.bot_id', 'ledger').has('$.origin', 'person')
          .has('$.state', 'started').has('$.status', 'working').has('$.session_id', task.sessionId).has('$.run_id', taskRuns[0]!.run_id);
      }
      const { rows } = await world.db.query('SELECT 1 FROM kortix.agent_chat_tasks WHERE task_id = $1', [taskId]);
      if (rows.length !== 1) throw new Error(`task rows ${rows.length}`);
    });

    await ctx.step('GET /bot-tasks: the task is working with its current step, counts {working: 1}; ?bot filters; another person lists none; ?view=bad → 400', async () => {
      const res = (await asMember.get(TASKS, { params })).status(200);
      res.body().schema(BotTaskListResponseSchema).has('$.counts', { needs_you: 0, ready: 0, working: 1, scheduled: 0 });
      const tasks = res.json<BotTaskListResponse>().tasks;
      if (tasks.length !== 1 || tasks[0]!.task_id !== taskId || tasks[0]!.status !== 'working' || tasks[0]!.current_step !== 'Total them') {
        throw new Error(`tasks ${JSON.stringify(tasks)}`);
      }
      (await asMember.get(`${TASKS}?bot=ledger`, { params })).status(200).body().has('$.tasks[0].task_id', taskId);
      (await asMember.get(`${TASKS}?bot=team-desk`, { params })).status(200).body().has('$.tasks', []);
      (await world.owner.get(TASKS, { params })).status(200).body().has('$.tasks', []).has('$.counts', { needs_you: 0, ready: 0, working: 0, scheduled: 0 });
      (await asMember.get(`${TASKS}?view=bad`, { params })).status(400).body().has('$.code', 'bot_invalid');
      (await asMember.get(`${TASKS}?limit=0`, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step("GET /bot-tasks/:taskId → 200 the detail with its steps; another person's read and an unknown id → 404 bot_task_not_found", async () => {
      (await asMember.get(TASK, { params: tp }))
        .status(200).body().schema(BotTaskDetailSchema)
        .has('$.task_id', taskId).has('$.brief', 'Total the invoices of March.').has('$.status', 'working').has('$.steps', steps)
        .has('$.report', null).has('$.outputs', []).has('$.reminders', []).has('$.open_ask_ids', []);
      (await world.owner.get(TASK, { params: tp })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.get(TASK, { params: { ...params, taskId: crypto.randomUUID() } })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.get(TASK, { params: { ...params, taskId: 'not-a-uuid' } })).status(404).body().has('$.code', 'bot_task_not_found');
    });

    await ctx.step("PATCH /bot-tasks/:taskId: another person → 404 bot_task_not_found; an empty body → 400 bot_invalid; title → 200 renamed", async () => {
      (await world.owner.patch(TASK, { state: 'done' }, { params: tp })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.patch(TASK, {}, { params: tp })).status(400).body().has('$.code', 'bot_invalid');
      (await asMember.patch(TASK, { title: ' Total the March invoices ' }, { params: tp }))
        .status(200).body().schema(BotTaskSchema).has('$.title', 'Total the March invoices').has('$.status', 'working');
    });

    await ctx.step('PATCH {state: done} → 200 status done with done_at; it leaves the open view and lists in view=done, counts back to 0', async () => {
      const res = (await asMember.patch(TASK, { state: 'done' }, { params: tp })).status(200);
      res.body().schema(BotTaskSchema).has('$.state', 'done').has('$.status', 'done').has('$.archived_at', null);
      if (!res.json<{ done_at: string | null }>().done_at) throw new Error('done_at not set');
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks', []).has('$.counts', { needs_you: 0, ready: 0, working: 0, scheduled: 0 });
      (await asMember.get(`${TASKS}?view=done`, { params })).status(200).body().has('$.tasks[0].task_id', taskId).has('$.tasks[0].status', 'done');
    });

    await ctx.step('PATCH {state: started} re-opens it → 200 status working, done_at null; it lists in the open view again', async () => {
      (await asMember.patch(TASK, { state: 'started' }, { params: tp }))
        .status(200).body().schema(BotTaskSchema).has('$.state', 'started').has('$.status', 'working').has('$.done_at', null);
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks[0].task_id', taskId).has('$.counts.working', 1);
    });

    await ctx.step('PATCH {state: archived} → 200 status archived with archived_at; it lists in no view', async () => {
      const res = (await asMember.patch(TASK, { state: 'archived' }, { params: tp })).status(200);
      res.body().schema(BotTaskSchema).has('$.state', 'archived').has('$.status', 'archived');
      if (!res.json<{ archived_at: string | null }>().archived_at) throw new Error('archived_at not set');
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks', []);
      (await asMember.get(`${TASKS}?view=done`, { params })).status(200).body().has('$.tasks', []);
      (await asMember.get(TASK, { params: tp })).status(200).body().has('$.status', 'archived');
    });
  } finally {
    // Cascades to agent_chat_runs.
    if (chatIds.length > 0) await world.db.query('DELETE FROM kortix.agent_chats WHERE chat_id = ANY($1::uuid[])', [chatIds]).catch(() => {});
    await world.db.query('DELETE FROM kortix.agent_profiles WHERE project_id = $1', [project.id]).catch(() => {});
    await world.close();
  }
});

flow('BOT-2', flowMeta('spaces', RETIRED_ROUTES, { timeoutMs: 60_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const p = { projectId: project.id, botId: 'ledger', itemId: crypto.randomUUID(), spaceId: crypto.randomUUID(), principalType: 'member', principalId: world.ownerUserId, handle: '%2B15550000000' };
  const retired: Array<['get' | 'post' | 'put' | 'del', string]> = [
    ['post', '/v1/workspaces/:projectId/bots/:botId/archive'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/unarchive'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/inbox'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/inbox'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/inbox/:itemId/resolve'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/channels'],
    ['put', '/v1/workspaces/:projectId/bots/:botId/channels/:spaceId'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/channels/:spaceId'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/members'],
    ['put', '/v1/workspaces/:projectId/bots/:botId/members/:principalType/:principalId'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/members/:principalType/:principalId'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/imessage/pairing'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/imessage/handles'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/imessage/handles/:handle'],
  ];
  const call = (method: 'get' | 'post' | 'put' | 'del', path: string) => {
    if (method === 'get') return world.owner.get(path, { params: p });
    if (method === 'del') return world.owner.del(path, { params: p });
    if (method === 'put') return world.owner.put(path, {}, { params: p });
    return world.owner.post(path, {}, { params: p });
  };
  try {
    await ctx.step('with kortix_bot off, every retired route → 403 feature_disabled', async () => {
      for (const [method, path] of retired) (await call(method, path)).status(403).body().has('$.code', 'feature_disabled');
    });
    await world.setFeature('kortix_bot', true);
    await ctx.step('with kortix_bot on, every retired route → 410 bot_route_retired', async () => {
      for (const [method, path] of retired) (await call(method, path)).status(410).body().has('$.code', 'bot_route_retired');
    });
  } finally {
    await world.close();
  }
});
