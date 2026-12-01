/**
 * Bots — the point of contact people chat with, behind `kortix_bot`.
 * Spec: tests/spec/end-to-end.md § 7a4. Source of truth:
 * apps/api/src/projects/routes/bots.ts + projects/lib/bots/service.ts;
 * wire contract @kortix/api-contract bots.ts.
 *
 * The local profile has no sandbox, so a Bot chat's FIRST session cannot be
 * created here (session create answers 503). The flow seeds the chat with a
 * minted Bot session instead and asserts the get-or-create returns it.
 */
import {
  BotChannelListResponseSchema,
  BotChannelSchema,
  BotChatSchema,
  BotInboxItemSchema,
  BotInboxListResponseSchema,
  BotListResponseSchema,
  BotRunListResponseSchema,
  BotSchema,
  type Bot,
  type BotChat,
  type BotInboxItem,
  type BotListResponse,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { openWorld } from '../fixtures/agent-principals';
import type { Space } from '../fixtures/space';

const ROUTES = [
  'GET /v1/projects/:projectId/bots',
  'POST /v1/projects/:projectId/bots',
  'GET /v1/projects/:projectId/bots/:botId',
  'PATCH /v1/projects/:projectId/bots/:botId',
  'POST /v1/projects/:projectId/bots/:botId/archive',
  'POST /v1/projects/:projectId/bots/:botId/unarchive',
  'POST /v1/projects/:projectId/bots/:botId/chat',
  'GET /v1/projects/:projectId/bots/:botId/runs',
  'GET /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox/:itemId/resolve',
  'GET /v1/projects/:projectId/bots/:botId/channels',
  'PUT /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'DELETE /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'POST /v1/projects/:projectId/spaces',
  'PATCH /v1/projects/:projectId/features',
  'GET /v1/projects/:projectId/sessions/:sessionId/scope',
];
const BOTS = '/v1/workspaces/:projectId/bots';
const BOT = `${BOTS}/:botId`;
const CHANNEL = `${BOT}/channels/:spaceId`;

flow('BOT-1', flowMeta('spaces', ROUTES, { timeoutMs: 180_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'bots' });
  const params = { projectId: project.id };
  const botIds: string[] = [];
  try {
    await ctx.step('with kortix_bot off (the default), GET /bots and POST /bots → 403 feature_disabled', async () => {
      (await world.owner.get(BOTS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.post(BOTS, { name: 'Off' }, { params })).status(403).body().has('$.code', 'feature_disabled');
    });

    await ctx.step('an anonymous caller → 401', async () => {
      (await ctx.client.as(ctx.P.ANON).get(BOTS, { params })).status(401);
    });

    await world.setFeature('kortix_bot', true);

    let shared = {} as Bot;
    let secret = {} as Bot;
    await ctx.step('the owner creates a workspace Bot → 201: idle, default agent, full access, memory folders named', async () => {
      const res = await world.owner.post(BOTS, { name: '  Release helper ', description: 'Ships releases', instructions: 'Answer in short lists.' }, { params });
      res.status(201).body().schema(BotSchema)
        .has('$.name', 'Release helper').has('$.visibility', 'workspace').has('$.agent_name', null).has('$.status', 'idle')
        .has('$.open_inbox_count', 0).has('$.access.use', true).has('$.access.configure', true).has('$.access.share', true);
      shared = res.json<Bot>();
      botIds.push(shared.bot_id);
      if (shared.memory_paths.bot !== `/Bots/${shared.bot_id}/Memory`) throw new Error(`memory_paths.bot ${shared.memory_paths.bot}`);
      if (!shared.memory_paths.mine.endsWith(`/Memory/bots/${shared.bot_id}`)) throw new Error(`memory_paths.mine ${shared.memory_paths.mine}`);
    });

    await ctx.step('a private Bot on the kortix agent → 201; an unknown agent or a blank name → 400 bot_invalid', async () => {
      const res = await world.owner.post(BOTS, { name: 'Owner notes', agent_name: 'kortix', visibility: 'private' }, { params });
      res.status(201).body().schema(BotSchema).has('$.agent_name', 'kortix').has('$.visibility', 'private');
      secret = res.json<Bot>();
      botIds.push(secret.bot_id);
      (await world.owner.post(BOTS, { name: 'Ghost', agent_name: 'ghost' }, { params })).status(400).body().has('$.code', 'bot_invalid');
      (await world.owner.post(BOTS, { name: '   ' }, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step('the owner lists both Bots', async () => {
      const res = await world.owner.get(BOTS, { params });
      res.status(200).body().schema(BotListResponseSchema);
      const ids = res.json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (!ids.includes(shared.bot_id) || !ids.includes(secret.bot_id)) throw new Error(`owner list ${ids.join(',')}`);
    });

    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    await ctx.step('a workspace member lists the workspace Bot only, with use but not configure or share', async () => {
      const list = (await asMember.get(BOTS, { params })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (list.length !== 1 || list[0] !== shared.bot_id) throw new Error(`member list ${list.join(',')}`);
      (await asMember.get(BOT, { params: { ...params, botId: shared.bot_id } }))
        .status(200).body().schema(BotSchema).has('$.access.use', true).has('$.access.configure', false).has('$.access.share', false);
    });

    await ctx.step('the private Bot is hidden from the member: GET, chat, inbox → 404 bot_not_found', async () => {
      const p = { ...params, botId: secret.bot_id };
      (await asMember.get(BOT, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.post(`${BOT}/chat`, {}, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.get(`${BOT}/inbox`, { params: p })).status(404).body().has('$.code', 'bot_not_found');
    });

    await ctx.step('PATCH by the member → 403 bot_forbidden; by the owner → 200 with the new instructions', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await asMember.patch(BOT, { instructions: 'x' }, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.patch(BOT, { instructions: 'Answer in short lists. Link every PR.' }, { params: p }))
        .status(200).body().schema(BotSchema).has('$.instructions', 'Answer in short lists. Link every PR.');
    });

    // The owner's chat, seeded: the local profile cannot create its first session.
    const botSession = await world.mintAgentSession({ agent: 'kortix', launcher: ctx.P.OWNER });
    await world.db.query(
      'INSERT INTO kortix.bot_chats (bot_id, user_id, current_session_id, generation) VALUES ($1, $2, $3, 1)',
      [shared.bot_id, world.ownerUserId, botSession.sessionId],
    );
    await world.db.query(
      "INSERT INTO kortix.bot_runs (bot_id, session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, 'chat', $3, 'Chat with Release helper')",
      [shared.bot_id, botSession.sessionId, world.ownerUserId],
    );

    await ctx.step('POST /chat twice → 200 with the same session and generation 1', async () => {
      const p = { ...params, botId: shared.bot_id };
      const first = (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200);
      first.body().schema(BotChatSchema).has('$.session_id', botSession.sessionId).has('$.generation', 1);
      const second = (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(200).json<BotChat>();
      if (second.session_id !== botSession.sessionId || second.generation !== 1) throw new Error(`second chat ${JSON.stringify(second)}`);
    });

    await ctx.step('apps: the member cannot block (403), a bad slug → 400; the owner blocks one connector → 200, and the open chat binds only the other', async () => {
      const p = { ...params, botId: shared.bot_id };
      const [{ account_id: accountId }] = (
        await world.db.query<{ account_id: string }>('SELECT account_id FROM kortix.projects WHERE project_id = $1', [project.id])
      ).rows;
      for (const slug of ['flow-crm', 'flow-wiki']) {
        const [{ connector_id: connectorId }] = (
          await world.db.query<{ connector_id: string }>(
            `INSERT INTO kortix.connectors (account_id, project_id, slug, name, provider_type, config)
             VALUES ($1, $2, $3, $3, 'http', '{"baseUrl":"https://example.test","auth":{"type":"none"}}') RETURNING connector_id`,
            [accountId, project.id, slug],
          )
        ).rows;
        await world.db.query(
          `INSERT INTO kortix.connector_connections (account_id, project_id, connector_id, owner_type, owner_id, label, is_default, status)
           VALUES ($1, $2, $3, 'project', NULL, $4, true, 'active')`,
          [accountId, project.id, connectorId, `${slug} shared`],
        );
      }
      (await asMember.patch(BOT, { blocked_connectors: ['flow-wiki'] }, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.patch(BOT, { blocked_connectors: ['Not A Slug'] }, { params: p })).status(400).body().has('$.code', 'bot_invalid');
      const blocked = (await world.owner.patch(BOT, { blocked_connectors: ['flow-wiki'] }, { params: p })).status(200).json<Bot>();
      if (JSON.stringify(blocked.blocked_connectors) !== '["flow-wiki"]') throw new Error(`blocked ${JSON.stringify(blocked.blocked_connectors)}`);
      if (blocked.memory_layer_keys.bot !== `bot:${shared.bot_id}` || blocked.memory_layer_keys.mine !== `bot:${shared.bot_id}:me`) {
        throw new Error(`memory keys ${JSON.stringify(blocked.memory_layer_keys)}`);
      }
      const scope = (await world.owner.get('/v1/workspaces/:projectId/sessions/:sessionId/scope', { params: { ...params, sessionId: botSession.sessionId } }))
        .status(200)
        .json<{ connector_bindings: Record<string, unknown>; connector_bindings_configured: boolean; connector_bindings_inherit_unbound: boolean }>();
      if (!scope.connector_bindings['flow-crm'] || scope.connector_bindings['flow-wiki'] || !scope.connector_bindings_configured || scope.connector_bindings_inherit_unbound) {
        throw new Error(`limited scope ${JSON.stringify(scope)}`);
      }
      // Every app back on: the chat inherits again.
      (await world.owner.patch(BOT, { blocked_connectors: [] }, { params: p })).status(200);
      const open = (await world.owner.get('/v1/workspaces/:projectId/sessions/:sessionId/scope', { params: { ...params, sessionId: botSession.sessionId } }))
        .status(200)
        .json<{ connector_bindings_configured: boolean; connector_bindings_inherit_unbound: boolean }>();
      if (open.connector_bindings_configured || !open.connector_bindings_inherit_unbound) throw new Error(`restored scope ${JSON.stringify(open)}`);
    });

    await ctx.step('runs: the owner reads the chat run; the member reads none (another person\'s chat)', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.get(`${BOT}/runs`, { params: p }))
        .status(200).body().schema(BotRunListResponseSchema).has('$.runs.length', 1).has('$.runs[0].trigger', 'chat').has('$.runs[0].session_id', botSession.sessionId);
      (await asMember.get(`${BOT}/runs`, { params: p })).status(200).body().has('$.runs.length', 0);
    });

    let item = {} as BotInboxItem;
    await ctx.step('inbox: a person cannot raise an item (403); a one-option decision → 400; the Bot session raises one → 201 for the owner', async () => {
      const p = { ...params, botId: shared.bot_id };
      const decision = { kind: 'decision', title: 'Ship today?', body: 'Tests are green.', options: ['yes', 'no'], recommended: 'yes' };
      (await world.owner.post(`${BOT}/inbox`, decision, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await botSession.client.post(`${BOT}/inbox`, { ...decision, options: ['yes'], recommended: null }, { params: p })).status(400).body().has('$.code', 'bot_invalid');
      const res = await botSession.client.post(`${BOT}/inbox`, decision, { params: p });
      res.status(201).body().schema(BotInboxItemSchema)
        .has('$.status', 'open').has('$.for_user_id', world.ownerUserId).has('$.session_id', botSession.sessionId).has('$.recommended', 'yes');
      item = res.json<BotInboxItem>();
    });

    await ctx.step('the owner sees it open and the Bot waiting; the member sees no item and cannot resolve it (404)', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.get(`${BOT}/inbox`, { params: p, query: { status: 'open' } })).status(200).body().schema(BotInboxListResponseSchema).has('$.items.length', 1);
      (await world.owner.get(BOT, { params: p })).status(200).body().has('$.status', 'waiting').has('$.open_inbox_count', 1);
      (await asMember.get(`${BOT}/inbox`, { params: p })).status(200).body().has('$.items.length', 0);
      (await asMember.post(`${BOT}/inbox/:itemId/resolve`, { answer: 'no' }, { params: { ...p, itemId: item.item_id } })).status(404);
    });

    await ctx.step('the owner resolves it → 200; the answer is queued into the Bot session; the Bot is idle again', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.post(`${BOT}/inbox/:itemId/resolve`, { answer: 'yes' }, { params: { ...p, itemId: item.item_id } }))
        .status(200).body().schema(BotInboxItemSchema).has('$.status', 'resolved').has('$.answer', 'yes').has('$.answered_by_user_id', world.ownerUserId);
      const queued = await world.db.query<{ session_id: string; text: string }>(
        "SELECT session_id, payload->>'text' AS text FROM kortix.session_lifecycle_commands WHERE idempotency_key = $1",
        [`bot-inbox:${item.item_id}`],
      );
      const row = queued.rows[0];
      if (!row || row.session_id !== botSession.sessionId || row.text !== 'Inbox answer for Ship today?: yes') throw new Error(`queued answer ${JSON.stringify(queued.rows)}`);
      (await world.owner.get(BOT, { params: p })).status(200).body().has('$.status', 'idle').has('$.open_inbox_count', 0);
      (await world.owner.get(`${BOT}/inbox`, { params: p, query: { status: 'resolved' } })).status(200).body().has('$.items.length', 1);
    });

    await world.setFeature('channels', true);
    let launch = '';
    await ctx.step('channels: the owner adds the Bot to #launch (200, twice), the member cannot (403), the owner removes it (204)', async () => {
      launch = (await world.owner.post('/v1/workspaces/:projectId/spaces', { name: 'Launch' }, { params })).status(201).json<Space>().space_id;
      const p = { ...params, botId: shared.bot_id, spaceId: launch };
      (await world.owner.put(CHANNEL, {}, { params: p })).status(200).body().schema(BotChannelSchema).has('$.space_id', launch).has('$.added_by_user_id', world.ownerUserId);
      (await world.owner.put(CHANNEL, {}, { params: p })).status(200);
      (await world.owner.get(`${BOT}/channels`, { params: p })).status(200).body().schema(BotChannelListResponseSchema).has('$.channels.length', 1);
      (await asMember.put(CHANNEL, {}, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await world.owner.put(CHANNEL, {}, { params: { ...p, spaceId: crypto.randomUUID() } })).status(400).body().has('$.code', 'bot_invalid');
      (await world.owner.del(CHANNEL, { params: p })).status(204);
      (await world.owner.get(`${BOT}/channels`, { params: p })).status(200).body().has('$.channels.length', 0);
    });

    await ctx.step('archive: archived for the owner, gone for the member, listed only with ?archived=1; chat → 403; unarchive → idle', async () => {
      const p = { ...params, botId: shared.bot_id };
      (await world.owner.post(`${BOT}/archive`, {}, { params: p })).status(200).body().schema(BotSchema).has('$.status', 'archived').has('$.access.use', false);
      (await asMember.get(BOT, { params: p })).status(404).body().has('$.code', 'bot_not_found');
      const plain = (await world.owner.get(BOTS, { params })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (plain.includes(shared.bot_id)) throw new Error('an archived Bot is in the plain list');
      const all = (await world.owner.get(BOTS, { params, query: { archived: 1 } })).status(200).json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (!all.includes(shared.bot_id)) throw new Error('an archived Bot is missing from ?archived=1');
      (await world.owner.post(`${BOT}/chat`, {}, { params: p })).status(403).body().has('$.code', 'bot_forbidden');
      (await asMember.post(`${BOT}/archive`, {}, { params: p })).status(404);
      (await world.owner.post(`${BOT}/unarchive`, {}, { params: p })).status(200).body().has('$.status', 'idle').has('$.archived_at', null);
    });
  } finally {
    if (botIds.length > 0) await world.db.query('DELETE FROM kortix.bots WHERE bot_id = ANY($1::uuid[])', [botIds]).catch(() => {});
    await world.close();
  }
});
