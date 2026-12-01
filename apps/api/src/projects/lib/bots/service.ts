/**
 * Bots (flag `kortix_bot`): the service behind `/v1/projects/:projectId/bots/*`.
 * Wire contract and access rules: @kortix/api-contract bots.ts (header).
 *
 * The routes build a `BotActor` from the credential and hand plain values
 * here; this file owns every rule. Rights on one Bot:
 * - `configure` and `share`: the owner and workspace admins (`isAdmin`,
 *   `project.write`);
 * - `use`: not archived, and `visibility: 'workspace'` or the owner.
 * A Bot the caller can neither use nor configure is `404 bot_not_found`, as
 * is an archived Bot for a caller who cannot configure it.
 *
 * Memory (`memory_paths`), Drive folders, no row: the Bot's shared memory is
 * `/Bots/<bot_id>/Memory` (the shape of a Space's `/Spaces/<id>/Memory`);
 * the caller's private memory with it is `<their folder>/Memory/bots/<bot_id>`
 * (the shape of a DM agent's folder, `memory/layers.ts`).
 *
 * Status: `archived`; else `waiting` while an inbox item the caller can see is
 * open; else `working` while a non-chat run (a child, channel or schedule run)
 * is running; else `idle`. A chat run stays `running` while it is the chat's
 * current session, so it does not count as work in progress.
 */
import type {
  Bot,
  BotChannel,
  BotChat,
  BotCreateInput,
  BotInboxCreateInput,
  BotInboxItem,
  BotRun,
  BotStatus,
  BotUpdateInput,
} from '@kortix/api-contract';
import { BOT_LIMITS, botMemoryLayerKey } from '@kortix/api-contract';
import { botChannels, botChats, botInboxItems, botRuns, bots, projectSessions, projectSpaces } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import { canSeeSpace, spaceAccessFor } from '../../../shared/space-access';
import { logger } from '../../../lib/logger';
import { loadProjectAgents } from '../../agents';
import { createSession, drainSessionLifecycleQueue, enqueueContinueSessionCommand } from '../../session-lifecycle';
import type { ProjectRow } from '../serializers';
import { loadSessionRuntimeContext } from '../session-runtime-context';
import { sessionIsTombstoned } from '../session-visibility';
import { botAccess, botVisible } from './access';
import { applyBotConnectorLimit, applyBotConnectorLimitToSessions, normalizeBlockedConnectors } from './connectors';
import { personalFolderOf } from './context';
import { BOT_CONTEXT_KEYS, BOT_SESSION_METADATA_KEY, BOT_SESSION_SOURCE, botMemoryFolder, botPersonalMemoryFolder } from './keys';
import { botPromptVersion } from './prompt';

type BotRow = typeof bots.$inferSelect;
type InboxRow = typeof botInboxItems.$inferSelect;

/** Who calls. `sessionId`: the session-bound credential's session, null for a person. */
export interface BotActor {
  userId: string;
  /** A workspace admin (`project.write`): configures and shares every Bot. */
  isAdmin: boolean;
  sessionId: string | null;
}

export type BotErrorCode = 'bot_not_found' | 'bot_forbidden' | 'bot_invalid';

export class BotError extends Error {
  constructor(
    readonly status: 400 | 403 | 404,
    readonly code: BotErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new BotError(404, 'bot_not_found', 'Bot not found.');
const forbidden = (message: string) => new BotError(403, 'bot_forbidden', message);
const invalid = (message: string) => new BotError(400, 'bot_invalid', message);

// ─── Access ─────────────────────────────────────────────────────────────────

export { botAccess, botVisible };

/** Status from the facts. Pure. */
export function botStatus(input: { archived: boolean; openInbox: number; working: boolean }): BotStatus {
  if (input.archived) return 'archived';
  if (input.openInbox > 0) return 'waiting';
  if (input.working) return 'working';
  return 'idle';
}

/** The inbox items a caller sees: their own, and the ones for anyone who can use the Bot. */
function inboxVisibleTo(userId: string) {
  return or(eq(botInboxItems.forUserId, userId), isNull(botInboxItems.forUserId));
}

async function loadBot(projectId: string, botId: string): Promise<BotRow | null> {
  if (!isUuid(botId)) return null;
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.botId, botId), eq(bots.projectId, projectId)))
    .limit(1);
  return row ?? null;
}

/** The Bot, visible to the caller, or `404`. */
async function visibleBot(projectId: string, botId: string, actor: BotActor): Promise<BotRow> {
  const row = await loadBot(projectId, botId);
  if (!row || !botVisible(row, actor)) throw notFound();
  return row;
}

async function configurableBot(projectId: string, botId: string, actor: BotActor): Promise<BotRow> {
  const row = await visibleBot(projectId, botId, actor);
  if (!botAccess(row, actor).configure) throw forbidden('Only the owner of this Bot and workspace admins can change it.');
  return row;
}

async function usableBot(projectId: string, botId: string, actor: BotActor): Promise<BotRow> {
  const row = await visibleBot(projectId, botId, actor);
  if (!botAccess(row, actor).use) {
    throw forbidden(row.archivedAt ? 'This Bot is archived.' : 'Only the owner of this private Bot can use it.');
  }
  return row;
}

// ─── Serialization ──────────────────────────────────────────────────────────

interface BotFacts {
  openInbox: Map<string, number>;
  working: Set<string>;
  personalFolder: string;
}

async function botFacts(projectId: string, botIds: string[], actor: BotActor): Promise<BotFacts> {
  if (botIds.length === 0) return { openInbox: new Map(), working: new Set(), personalFolder: '' };
  const [inbox, running, personalFolder] = await Promise.all([
    db
      .select({ botId: botInboxItems.botId, count: sql<number>`count(*)::int` })
      .from(botInboxItems)
      .where(and(inArray(botInboxItems.botId, botIds), eq(botInboxItems.status, 'open'), inboxVisibleTo(actor.userId)))
      .groupBy(botInboxItems.botId),
    db
      .selectDistinct({ botId: botRuns.botId })
      .from(botRuns)
      .where(and(inArray(botRuns.botId, botIds), eq(botRuns.status, 'running'), ne(botRuns.trigger, 'chat'))),
    personalFolderOf(projectId, actor.userId),
  ]);
  return {
    openInbox: new Map(inbox.map((row) => [row.botId, Number(row.count)])),
    working: new Set(running.map((row) => row.botId)),
    personalFolder,
  };
}

function serializeBot(row: BotRow, actor: BotActor, facts: BotFacts): Bot {
  const openInbox = facts.openInbox.get(row.botId) ?? 0;
  return {
    bot_id: row.botId,
    project_id: row.projectId,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    agent_name: row.agentName,
    owner_user_id: row.ownerUserId,
    visibility: row.visibility === 'private' ? 'private' : 'workspace',
    status: botStatus({ archived: row.archivedAt !== null, openInbox, working: facts.working.has(row.botId) }),
    memory_paths: { bot: botMemoryFolder(row.botId), mine: botPersonalMemoryFolder(facts.personalFolder, row.botId) },
    memory_layer_keys: { bot: botMemoryLayerKey(row.botId, 'bot'), mine: botMemoryLayerKey(row.botId, 'mine') },
    blocked_connectors: normalizeBlockedConnectors(row.blockedConnectors),
    open_inbox_count: openInbox,
    access: botAccess(row, actor),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    archived_at: row.archivedAt?.toISOString() ?? null,
  };
}

async function serializeOne(row: BotRow, actor: BotActor): Promise<Bot> {
  return serializeBot(row, actor, await botFacts(row.projectId, [row.botId], actor));
}

function serializeInboxItem(row: InboxRow): BotInboxItem {
  return {
    item_id: row.itemId,
    bot_id: row.botId,
    kind: row.kind as BotInboxItem['kind'],
    title: row.title,
    body: row.body,
    options: Array.isArray(row.options) ? row.options : [],
    recommended: row.recommended,
    link: row.link,
    session_id: row.sessionId,
    for_user_id: row.forUserId,
    space_id: row.spaceId,
    status: row.status === 'resolved' ? 'resolved' : 'open',
    answer: row.answer,
    answered_by_user_id: row.answeredByUserId,
    created_at: row.createdAt.toISOString(),
    resolved_at: row.resolvedAt?.toISOString() ?? null,
  };
}

function serializeRun(row: typeof botRuns.$inferSelect): BotRun {
  return {
    run_id: row.runId,
    bot_id: row.botId,
    session_id: row.sessionId,
    parent_session_id: row.parentSessionId,
    trigger: row.trigger as BotRun['trigger'],
    requested_by_user_id: row.requestedByUserId,
    space_id: row.spaceId,
    title: row.title,
    status: row.status as BotRun['status'],
    created_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
  };
}

function serializeChannel(row: typeof botChannels.$inferSelect): BotChannel {
  return { bot_id: row.botId, space_id: row.spaceId, added_by_user_id: row.addedByUserId, created_at: row.createdAt.toISOString() };
}

// ─── Bots ───────────────────────────────────────────────────────────────────

/** Bots the caller can use, newest last; `archived` adds the archived ones the caller can configure. */
export async function listBots(project: ProjectRow, actor: BotActor, opts: { archived: boolean }): Promise<Bot[]> {
  const rows = await db
    .select()
    .from(bots)
    .where(eq(bots.projectId, project.projectId))
    .orderBy(bots.createdAt)
    .limit(BOT_LIMITS.list_max * 4);
  const shown = rows
    .filter((row) => (row.archivedAt === null ? botAccess(row, actor).use : opts.archived && botAccess(row, actor).configure))
    .slice(0, BOT_LIMITS.list_max);
  const facts = await botFacts(project.projectId, shown.map((row) => row.botId), actor);
  return shown.map((row) => serializeBot(row, actor, facts));
}

export async function getBot(project: ProjectRow, actor: BotActor, botId: string): Promise<Bot> {
  return serializeOne(await visibleBot(project.projectId, botId, actor), actor);
}

/** An agent name the project runs, else `400`. Null is the project default. */
async function assertKnownAgent(project: ProjectRow, agentName: string | null | undefined): Promise<void> {
  if (agentName === null || agentName === undefined) return;
  const loaded = await loadProjectAgents(project, { forceRefresh: 'tip-proof' });
  const known =
    loaded.specs.some((spec) => spec.name === agentName) ||
    (agentName === MY_KORTIX_AGENT_NAME && loaded.builtinAgents?.my_kortix === true);
  if (!known) throw invalid(`No agent "${agentName}" in this workspace.`);
}

export async function createBot(project: ProjectRow, actor: BotActor, input: BotCreateInput): Promise<Bot> {
  await assertKnownAgent(project, input.agent_name);
  const [row] = await db
    .insert(bots)
    .values({
      projectId: project.projectId,
      name: input.name.trim(),
      description: input.description ?? '',
      instructions: input.instructions ?? '',
      agentName: input.agent_name ?? null,
      ownerUserId: actor.userId,
      visibility: input.visibility ?? 'workspace',
    })
    .returning();
  return serializeOne(row!, actor);
}

export async function updateBot(project: ProjectRow, actor: BotActor, botId: string, input: BotUpdateInput): Promise<Bot> {
  const row = await configurableBot(project.projectId, botId, actor);
  if (input.visibility !== undefined && input.visibility !== row.visibility && !botAccess(row, actor).share) {
    throw forbidden('Only the owner of this Bot and workspace admins can change who uses it.');
  }
  if (input.agent_name !== undefined) await assertKnownAgent(project, input.agent_name);
  const patch: Partial<typeof bots.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) patch.name = input.name.trim();
  if (input.description !== undefined) patch.description = input.description;
  if (input.instructions !== undefined) patch.instructions = input.instructions;
  if (input.agent_name !== undefined) patch.agentName = input.agent_name;
  if (input.visibility !== undefined) patch.visibility = input.visibility;
  const blocked = input.blocked_connectors === undefined ? null : normalizeBlockedConnectors(input.blocked_connectors);
  const blockedChanged = blocked !== null && JSON.stringify(blocked) !== JSON.stringify(normalizeBlockedConnectors(row.blockedConnectors));
  if (blocked !== null) patch.blockedConnectors = blocked;
  const [updated] = await db.update(bots).set(patch).where(eq(bots.botId, row.botId)).returning();
  if (blockedChanged) await applyLimitToOpenChats(project.projectId, updated!);
  return serializeOne(updated!, actor);
}

/**
 * A changed apps list reaches every open chat of the Bot from its next
 * connector call. Runs already started keep the scope they started with.
 */
async function applyLimitToOpenChats(projectId: string, bot: BotRow): Promise<void> {
  const chats = await db
    .select({ sessionId: botChats.currentSessionId })
    .from(botChats)
    .where(and(eq(botChats.botId, bot.botId), isNotNull(botChats.currentSessionId)));
  await applyBotConnectorLimitToSessions(
    projectId,
    chats.flatMap((chat) => (chat.sessionId ? [chat.sessionId] : [])),
    normalizeBlockedConnectors(bot.blockedConnectors),
  );
}

export async function setBotArchived(project: ProjectRow, actor: BotActor, botId: string, archived: boolean): Promise<Bot> {
  const row = await configurableBot(project.projectId, botId, actor);
  if ((row.archivedAt !== null) === archived) return serializeOne(row, actor);
  const now = new Date();
  const [updated] = await db
    .update(bots)
    .set({ archivedAt: archived ? now : null, updatedAt: now })
    .where(eq(bots.botId, row.botId))
    .returning();
  return serializeOne(updated!, actor);
}

// ─── Chat ───────────────────────────────────────────────────────────────────

type ChatRow = typeof botChats.$inferSelect;

function serializeChat(row: ChatRow): BotChat {
  return {
    bot_id: row.botId,
    user_id: row.userId,
    session_id: row.currentSessionId ?? '',
    generation: Math.max(1, row.generation),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** Whether the chat's session can take another message: it exists in the project, is not failed and not deleted. */
async function sessionContinues(projectId: string, sessionId: string | null): Promise<'continues' | 'failed' | 'gone'> {
  if (!sessionId) return 'gone';
  const [row] = await db
    .select({ status: projectSessions.status, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!row || sessionIsTombstoned(row)) return 'gone';
  return row.status === 'failed' ? 'failed' : 'continues';
}

/**
 * The session runs on the Bot's current prompt: its `kortix.bot.version`
 * matches the Bot now. A sandbox reads the prompt once, at boot, so a session
 * made before the Bot's name, description or instructions changed (or before
 * the prompt text changed) still answers as the old Bot.
 */
async function sessionRunsCurrentPrompt(sessionId: string, bot: BotRow): Promise<boolean> {
  const context = await loadSessionRuntimeContext(sessionId);
  return context?.[BOT_CONTEXT_KEYS.version] === botPromptVersion(bot);
}

/** Returned when the Bot chat session could not be created: the create error's status and body. */
export class BotChatCreateError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? 'The Bot chat session was not created.'));
  }
}

/**
 * The caller's private chat with the Bot, and the one session it continues.
 * The first call creates the session; a later call returns the same session
 * while it can continue. A failed or deleted session is replaced: a new
 * session, `generation` + 1, the old chat run settled. So is a session that
 * runs on an old Bot prompt (`sessionRunsCurrentPrompt`): an edit to the
 * Bot's name, description or instructions takes effect in a new chat
 * session the next time the person opens the chat. The create is keyed
 * `bot-chat:<bot>:<user>:<generation>`, so two concurrent first calls make
 * one session.
 */
export async function ensureBotChat(project: ProjectRow, actor: BotActor, botId: string): Promise<BotChat> {
  const bot = await usableBot(project.projectId, botId, actor);
  const [existing] = await db
    .select()
    .from(botChats)
    .where(and(eq(botChats.botId, bot.botId), eq(botChats.userId, actor.userId)))
    .limit(1);
  const found = existing ? await sessionContinues(project.projectId, existing.currentSessionId) : 'gone';
  const state = found === 'continues' && !(await sessionRunsCurrentPrompt(existing!.currentSessionId!, bot)) ? 'stale' : found;
  const blocked = normalizeBlockedConnectors(bot.blockedConnectors);
  if (existing && state === 'continues') {
    // Bind connectors connected since the last open; a no-op without a limit.
    if (blocked.length > 0) await applyBotConnectorLimit({ projectId: project.projectId, sessionId: existing.currentSessionId!, blocked });
    return serializeChat(existing);
  }

  const previousGeneration = existing?.generation ?? 0;
  const generation = previousGeneration + 1;
  const result = await createSession({
    source: BOT_SESSION_SOURCE,
    project,
    userId: actor.userId,
    requestingPrincipalType: 'human',
    // `space_id: null`: a private chat is filed in no channel.
    body: { ...(bot.agentName ? { agent_name: bot.agentName } : {}), space_id: null },
    metadata: { name: bot.name, [BOT_SESSION_METADATA_KEY]: bot.botId },
    visibility: 'private',
    inSession: false,
    callerSessionId: null,
    idempotencyKey: `bot-chat:${bot.botId}:${actor.userId}:${generation}`,
  });
  const sessionId = result.row?.sessionId ?? result.sessionId ?? null;
  if (result.error || !sessionId) {
    throw new BotChatCreateError(result.error?.status ?? 503, result.error?.body ?? { error: 'The Bot chat session was not created.' });
  }
  // Before the chat is handed out: the person's first message already runs under the Bot's apps list.
  if (blocked.length > 0) await applyBotConnectorLimit({ projectId: project.projectId, sessionId, blocked });

  const now = new Date();
  await db.transaction(async (tx) => {
    if (existing?.currentSessionId) {
      await tx
        .update(botRuns)
        .set({ status: state === 'failed' ? 'failed' : 'done', finishedAt: now })
        .where(and(eq(botRuns.sessionId, existing.currentSessionId), eq(botRuns.status, 'running')));
    }
    // Compare-and-set on the generation: a concurrent call that already moved the chat wins.
    await tx
      .insert(botChats)
      .values({ botId: bot.botId, userId: actor.userId, currentSessionId: sessionId, generation, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [botChats.botId, botChats.userId],
        set: { currentSessionId: sessionId, generation, updatedAt: now },
        setWhere: eq(botChats.generation, previousGeneration),
      });
    await tx
      .insert(botRuns)
      .values({
        botId: bot.botId,
        sessionId,
        trigger: 'chat',
        requestedByUserId: actor.userId,
        title: `Chat with ${bot.name}`.slice(0, 200),
      })
      .onConflictDoNothing({ target: botRuns.sessionId });
  });
  const [chat] = await db
    .select()
    .from(botChats)
    .where(and(eq(botChats.botId, bot.botId), eq(botChats.userId, actor.userId)))
    .limit(1);
  return serializeChat(chat!);
}

// ─── Runs ───────────────────────────────────────────────────────────────────

/** Configure: every run. Use: the caller's own runs and the channel runs of channels the caller can see. */
export async function listBotRuns(project: ProjectRow, actor: BotActor, botId: string): Promise<BotRun[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const access = botAccess(bot, actor);
  const rows = await db
    .select()
    .from(botRuns)
    .where(
      access.configure
        ? eq(botRuns.botId, bot.botId)
        : and(eq(botRuns.botId, bot.botId), or(eq(botRuns.requestedByUserId, actor.userId), isNotNull(botRuns.spaceId))),
    )
    .orderBy(desc(botRuns.createdAt))
    .limit(BOT_LIMITS.list_max);
  if (access.configure) return rows.map(serializeRun);
  const spaceIds = [...new Set(rows.flatMap((row) => (row.spaceId && row.requestedByUserId !== actor.userId ? [row.spaceId] : [])))];
  const seen = await visibleSpaceIds(project.projectId, actor, spaceIds);
  return rows.filter((row) => row.requestedByUserId === actor.userId || (row.spaceId !== null && seen.has(row.spaceId))).map(serializeRun);
}

async function visibleSpaceIds(projectId: string, actor: BotActor, spaceIds: string[]): Promise<Set<string>> {
  if (spaceIds.length === 0) return new Set();
  const [rows, access] = await Promise.all([
    db
      .select({ spaceId: projectSpaces.spaceId, kind: projectSpaces.kind, visibility: projectSpaces.visibility, isDefault: projectSpaces.isDefault })
      .from(projectSpaces)
      .where(and(eq(projectSpaces.projectId, projectId), inArray(projectSpaces.spaceId, spaceIds))),
    spaceAccessFor(projectId, actor.userId, actor.sessionId),
  ]);
  return new Set(rows.filter((row) => row.kind === 'channel' && canSeeSpace(row, access)).map((row) => row.spaceId));
}

// ─── Inbox ──────────────────────────────────────────────────────────────────

/**
 * The Bot raises an item. Only the Bot's own session may: a session-bound
 * credential whose session is a run of this Bot or a chat's current session.
 */
export async function createBotInboxItem(project: ProjectRow, actor: BotActor, botId: string, input: BotInboxCreateInput): Promise<BotInboxItem> {
  const bot = await loadBot(project.projectId, botId);
  if (!bot) throw notFound();
  if (!actor.sessionId) throw forbidden('Only the Bot\'s own session raises inbox items.');
  const [run] = await db
    .select({ userId: botRuns.requestedByUserId, spaceId: botRuns.spaceId })
    .from(botRuns)
    .where(and(eq(botRuns.botId, bot.botId), eq(botRuns.sessionId, actor.sessionId)))
    .limit(1);
  const [chat] = run
    ? [undefined]
    : await db
        .select({ userId: botChats.userId })
        .from(botChats)
        .where(and(eq(botChats.botId, bot.botId), eq(botChats.currentSessionId, actor.sessionId)))
        .limit(1);
  if (!run && !chat) throw forbidden('Only the Bot\'s own session raises inbox items.');
  if (bot.archivedAt) throw forbidden('This Bot is archived.');
  const options = input.options ?? [];
  if (input.kind === 'decision' && options.length < 2) throw invalid('A decision needs at least two options.');
  if (input.recommended && !options.includes(input.recommended)) throw invalid('`recommended` must be one of `options`.');
  const spaceId = run?.spaceId ?? null;
  const [row] = await db
    .insert(botInboxItems)
    .values({
      botId: bot.botId,
      kind: input.kind,
      title: input.title.trim(),
      body: input.body ?? '',
      options,
      recommended: input.recommended ?? null,
      link: input.link ?? null,
      sessionId: actor.sessionId,
      // Channel work is for anyone who can use the Bot; a private chat's item is the person's own.
      forUserId: spaceId ? null : (run?.userId ?? chat?.userId ?? null),
      spaceId,
    })
    .returning();
  return serializeInboxItem(row!);
}

export async function listBotInbox(project: ProjectRow, actor: BotActor, botId: string, status: 'open' | 'resolved' | undefined): Promise<BotInboxItem[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const rows = await db
    .select()
    .from(botInboxItems)
    .where(and(eq(botInboxItems.botId, bot.botId), inboxVisibleTo(actor.userId), status ? eq(botInboxItems.status, status) : undefined))
    .orderBy(desc(botInboxItems.createdAt))
    .limit(BOT_LIMITS.list_max);
  return rows.map(serializeInboxItem);
}

/** The text the answer reaches the Bot's session as. */
export function inboxAnswerText(item: Pick<InboxRow, 'title' | 'kind'>, answer: string): string {
  const said = answer.trim() || (item.kind === 'report' ? 'Read.' : 'Resolved with no comment.');
  return `Inbox answer for ${item.title}: ${said}`;
}

/**
 * A person answers an item. The answer reaches the session that raised it as
 * a message. An item already resolved is returned unchanged.
 */
export async function resolveBotInboxItem(project: ProjectRow, actor: BotActor, botId: string, itemId: string, answer: string | undefined): Promise<BotInboxItem> {
  const bot = await visibleBot(project.projectId, botId, actor);
  if (!isUuid(itemId)) throw notFound();
  const [item] = await db
    .select()
    .from(botInboxItems)
    .where(and(eq(botInboxItems.itemId, itemId), eq(botInboxItems.botId, bot.botId), inboxVisibleTo(actor.userId)))
    .limit(1);
  if (!item) throw notFound();
  if (item.forUserId === null && !botAccess(bot, actor).use) throw forbidden('Only people who can use this Bot answer its inbox.');
  if (item.status === 'resolved') return serializeInboxItem(item);
  const text = answer ?? '';
  if (item.kind === 'decision' && text.trim() === '') throw invalid('A decision needs an answer.');
  const [resolved] = await db
    .update(botInboxItems)
    .set({ status: 'resolved', answer: text, answeredByUserId: actor.userId, resolvedAt: new Date() })
    .where(and(eq(botInboxItems.itemId, item.itemId), eq(botInboxItems.status, 'open')))
    .returning();
  if (!resolved) {
    const [current] = await db.select().from(botInboxItems).where(eq(botInboxItems.itemId, item.itemId)).limit(1);
    return serializeInboxItem(current!);
  }
  const key = `bot-inbox:${item.itemId}`;
  try {
    await enqueueContinueSessionCommand({
      source: BOT_SESSION_SOURCE,
      projectId: project.projectId,
      accountId: project.accountId,
      sessionId: item.sessionId,
      actorUserId: actor.userId,
      text: inboxAnswerText(item, text),
      idempotencyKey: key,
    });
    drainSessionLifecycleQueue({ idempotencyKey: key, burst: false }).catch(() => {});
  } catch (error) {
    logger.warn('[bots] inbox answer not queued', { item_id: item.itemId, error: error instanceof Error ? error.message : String(error) });
  }
  return serializeInboxItem(resolved);
}

// ─── Channels ───────────────────────────────────────────────────────────────

export async function listBotChannels(project: ProjectRow, actor: BotActor, botId: string): Promise<BotChannel[]> {
  const bot = await visibleBot(project.projectId, botId, actor);
  const rows = await db.select().from(botChannels).where(eq(botChannels.botId, bot.botId)).orderBy(botChannels.createdAt);
  const seen = await visibleSpaceIds(project.projectId, actor, rows.map((row) => row.spaceId));
  return rows.filter((row) => seen.has(row.spaceId)).map(serializeChannel);
}

/** Add the Bot to a Channel: configure, and the caller sees the Channel (a member of a private one). Idempotent. */
export async function addBotChannel(project: ProjectRow, actor: BotActor, botId: string, spaceId: string): Promise<BotChannel> {
  const bot = await configurableBot(project.projectId, botId, actor);
  if (bot.archivedAt) throw forbidden('This Bot is archived.');
  if (!isUuid(spaceId)) throw invalid('No such channel in this workspace.');
  const [space] = await db
    .select({ spaceId: projectSpaces.spaceId, kind: projectSpaces.kind, visibility: projectSpaces.visibility, isDefault: projectSpaces.isDefault, archivedAt: projectSpaces.archivedAt })
    .from(projectSpaces)
    .where(and(eq(projectSpaces.spaceId, spaceId), eq(projectSpaces.projectId, project.projectId)))
    .limit(1);
  if (!space || space.kind !== 'channel') throw invalid('No such channel in this workspace.');
  if (space.archivedAt) throw invalid('The channel is archived.');
  if (!canSeeSpace(space, await spaceAccessFor(project.projectId, actor.userId, actor.sessionId))) {
    throw forbidden('Only a member of the channel adds a Bot to it.');
  }
  await db
    .insert(botChannels)
    .values({ botId: bot.botId, spaceId: space.spaceId, addedByUserId: actor.userId })
    .onConflictDoNothing({ target: [botChannels.botId, botChannels.spaceId] });
  const [row] = await db
    .select()
    .from(botChannels)
    .where(and(eq(botChannels.botId, bot.botId), eq(botChannels.spaceId, space.spaceId)))
    .limit(1);
  return serializeChannel(row!);
}

/** Remove the Bot from a Channel: configure. Removing one it is not in is a no-op. */
export async function removeBotChannel(project: ProjectRow, actor: BotActor, botId: string, spaceId: string): Promise<void> {
  const bot = await configurableBot(project.projectId, botId, actor);
  if (!isUuid(spaceId)) return;
  await db.delete(botChannels).where(and(eq(botChannels.botId, bot.botId), eq(botChannels.spaceId, spaceId)));
}
