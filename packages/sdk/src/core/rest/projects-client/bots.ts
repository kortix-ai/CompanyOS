/**
 * Bots (project flag `kortix_bot`): the point of contact. People chat with a
 * Bot; a Bot runs on an Agent, keeps memory, and does work in child sessions
 * that report back to it.
 *
 * - Each person has one private chat with a Bot (`openBotChat`): open its
 *   `session_id` with `useSession`. The API replaces the session when it can
 *   no longer continue (`generation` + 1).
 * - Shared work happens in Channels (spaces) the Bot joins (`addBotChannel`).
 * - `Bot.access` says what the caller may do: `use`, `configure` (edit,
 *   channels, archive), `share` (change `visibility`).
 *
 * The API owns every rule (`/v1/workspaces/:projectId/bots/*`, also mounted
 * as `/v1/projects/:projectId/bots/*`). A refusal rejects with an `ApiError`:
 * 404 `bot_not_found`, 403 `bot_forbidden`, 400 `bot_invalid`. The wire types
 * mirror `@kortix/api-contract` bots.ts; this package does not import it
 * (`src/contract-drift.test.ts` holds the two equal).
 */

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** `private`: only the owner can use the Bot. `workspace`: every workspace member can. */
export type BotVisibility = 'private' | 'workspace';

/** `idle`: nothing runs or waits. `working`: a run is in progress. `waiting`: an inbox item waits for a person. */
export type BotStatus = 'idle' | 'working' | 'waiting' | 'archived';

/** The caller's rights on one Bot. */
export interface BotAccess {
  use: boolean;
  configure: boolean;
  share: boolean;
}

export interface Bot {
  bot_id: string;
  project_id: string;
  name: string;
  description: string;
  /** Standing instructions a person wrote. The Bot's learned memory lives in Drive (`memory_paths`). */
  instructions: string;
  /** The Agent this Bot runs on; null = the project default agent. */
  agent_name: string | null;
  owner_user_id: string;
  visibility: BotVisibility;
  status: BotStatus;
  /** Drive folders. `bot`: shared with everyone who can use the Bot. `mine`: private to the caller. */
  memory_paths: { bot: string; mine: string };
  /**
   * The memory layer keys of the same two folders, for the memory hooks
   * (`useWorkspaceMemoryPages`, `useAddBotMemoryNote`). `bot`: written by
   * people with `access.configure`. `mine`: read and written by the caller only.
   */
  memory_layer_keys: { bot: string; mine: string };
  /**
   * Connector slugs the Bot's sessions may not use; empty = every connector its
   * agent may use. A change reaches the Bot's open chats and every session it
   * starts later. The agent's own grant never changes.
   */
  blocked_connectors: string[];
  /** Open inbox items the caller can see. */
  open_inbox_count: number;
  access: BotAccess;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface BotCreateInput {
  /** 1–80 characters after trimming. */
  name: string;
  description?: string;
  instructions?: string;
  /** null = the project default agent. */
  agent_name?: string | null;
  visibility?: BotVisibility;
}

/** Every field optional. `visibility` needs `access.share`. */
export type BotUpdateInput = Partial<BotCreateInput> & {
  /** The full new list of connector slugs the Bot may not use (replaces the old one). */
  blocked_connectors?: string[];
};

/** The caller's private chat with a Bot: the session to open. */
export interface BotChat {
  bot_id: string;
  user_id: string;
  session_id: string;
  /** Starts at 1; +1 each time the API replaces a session that can no longer continue. */
  generation: number;
  created_at: string;
  updated_at: string;
}

export type BotRunTrigger = 'chat' | 'channel' | 'child' | 'schedule';
export type BotRunStatus = 'running' | 'done' | 'failed';

/** One run = one session the Bot owns: who asked, what started it, where. */
export interface BotRun {
  run_id: string;
  bot_id: string;
  session_id: string;
  parent_session_id: string | null;
  trigger: BotRunTrigger;
  /** The person whose request started the run; null for a schedule. */
  requested_by_user_id: string | null;
  /** The Channel the run belongs to; null for a private chat. */
  space_id: string | null;
  title: string;
  status: BotRunStatus;
  created_at: string;
  finished_at: string | null;
}

/** `decision`: pick one of `options`. `review`: accept or reject a result. `permission`: allow an action. `report`: an FYI. */
export type BotInboxKind = 'decision' | 'review' | 'permission' | 'report';
export type BotInboxStatus = 'open' | 'resolved';

/** What the Bot asks a person to do ("Needs you"). */
export interface BotInboxItem {
  item_id: string;
  bot_id: string;
  kind: BotInboxKind;
  title: string;
  body: string;
  options: string[];
  /** The Bot's pick among `options`. */
  recommended: string | null;
  /** The result under review (PR, file path, URL); null when none. */
  link: string | null;
  /** The session that raised it; the answer goes back there. */
  session_id: string;
  /** The person the item is for; null = anyone with `use` on the Bot. */
  for_user_id: string | null;
  space_id: string | null;
  status: BotInboxStatus;
  answer: string | null;
  answered_by_user_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

/** A person's answer. It is delivered to the item's session as a message. A `report` needs none. */
export interface BotInboxResolveInput {
  answer?: string;
}

/** A Bot's membership in a Channel (space). */
export interface BotChannel {
  bot_id: string;
  space_id: string;
  added_by_user_id: string;
  created_at: string;
}

function segment(value: string, what: string): string {
  if (value === '.' || value === '..' || !value) {
    throw new Error(`Refused the ${what} "${value}": a "." or ".." segment would send the request to another endpoint. Pass ids exactly as Kortix prints them.`);
  }
  return encodeURIComponent(value);
}

const botsPath = (projectId: string) => `/workspaces/${segment(projectId, 'workspace id')}/bots`;
const botPath = (projectId: string, botId: string) => `${botsPath(projectId)}/${segment(botId, 'bot id')}`;

/** The Bots the caller can use. `archived: true` adds the archived ones the caller can configure. */
export async function listBots(projectId: string, options?: { archived?: boolean }): Promise<Bot[]> {
  const suffix = options?.archived ? '?archived=1' : '';
  return unwrap(await backendApi.get<{ bots: Bot[] }>(`${botsPath(projectId)}${suffix}`), 'Bots request failed').bots;
}

/** Create a Bot; the caller owns it. */
export async function createBot(projectId: string, input: BotCreateInput): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(botsPath(projectId), input, { showErrors: false }), 'Bot create failed');
}

export async function getBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.get<Bot>(botPath(projectId, botId)), 'Bot request failed');
}

/** Change a Bot (`access.configure`; `visibility` needs `access.share`). */
export async function updateBot(projectId: string, botId: string, input: BotUpdateInput): Promise<Bot> {
  return unwrap(await backendApi.patch<Bot>(botPath(projectId, botId), input, { showErrors: false }), 'Bot update failed');
}

/** Archive a Bot (`access.configure`). Only people who can configure it still see it. */
export async function archiveBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(`${botPath(projectId, botId)}/archive`, {}), 'Bot archive failed');
}

export async function unarchiveBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(`${botPath(projectId, botId)}/unarchive`, {}), 'Bot unarchive failed');
}

/**
 * Get or create the caller's private chat with a Bot (`access.use`). Open
 * `session_id` with `useSession`. Safe to call on every mount: the same chat
 * comes back until the API replaces its session.
 */
export async function openBotChat(projectId: string, botId: string): Promise<BotChat> {
  return unwrap(await backendApi.post<BotChat>(`${botPath(projectId, botId)}/chat`, {}), 'Bot chat request failed');
}

/** The Bot's runs: the caller's own and channel runs, or all of them with `access.configure`. */
export async function listBotRuns(projectId: string, botId: string): Promise<BotRun[]> {
  return unwrap(await backendApi.get<{ runs: BotRun[] }>(`${botPath(projectId, botId)}/runs`), 'Bot runs request failed').runs;
}

/** The inbox items the caller can see, optionally only `open` or `resolved` ones. */
export async function listBotInbox(projectId: string, botId: string, options?: { status?: BotInboxStatus }): Promise<BotInboxItem[]> {
  const suffix = options?.status ? `?status=${encodeURIComponent(options.status)}` : '';
  return unwrap(await backendApi.get<{ items: BotInboxItem[] }>(`${botPath(projectId, botId)}/inbox${suffix}`), 'Bot inbox request failed').items;
}

/** Answer an inbox item. The answer goes to the session that raised it. */
export async function resolveBotInboxItem(projectId: string, botId: string, itemId: string, input: BotInboxResolveInput = {}): Promise<BotInboxItem> {
  return unwrap(
    await backendApi.post<BotInboxItem>(`${botPath(projectId, botId)}/inbox/${segment(itemId, 'inbox item id')}/resolve`, input, { showErrors: false }),
    'Bot inbox resolve failed',
  );
}

/** The Channels the Bot is a member of. */
export async function listBotChannels(projectId: string, botId: string): Promise<BotChannel[]> {
  return unwrap(await backendApi.get<{ channels: BotChannel[] }>(`${botPath(projectId, botId)}/channels`), 'Bot channels request failed').channels;
}

/** Add the Bot to a Channel (`access.configure`, and the caller is a member of the Channel). Idempotent. */
export async function addBotChannel(projectId: string, botId: string, spaceId: string): Promise<BotChannel> {
  return unwrap(
    await backendApi.put<BotChannel>(`${botPath(projectId, botId)}/channels/${segment(spaceId, 'space id')}`, {}, { showErrors: false }),
    'Bot channel add failed',
  );
}

/** Remove the Bot from a Channel (`access.configure`). */
export async function removeBotChannel(projectId: string, botId: string, spaceId: string): Promise<void> {
  unwrap(await backendApi.delete<unknown>(`${botPath(projectId, botId)}/channels/${segment(spaceId, 'space id')}`, { showErrors: false }), 'Bot channel remove failed');
}
