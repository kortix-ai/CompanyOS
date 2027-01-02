import { config } from '../../config';
import type { LinkMeta } from '../../shared/html-link-meta';
import { GITHUB_API } from '../github-http';

/**
 * What an app link points at, for its hover card: a GitHub, Linear, Notion,
 * Google or Slack record's title, where it is, who and when. `fetchLinkMeta`
 * reads a page's own tags; a private record answers a sign-in page there, so
 * these come from the app's API instead.
 *
 * Who may see what:
 * - a public GitHub resource: any project reader. Only an answer GitHub marks
 *   `private: false` is returned, whatever the server's own token can reach.
 * - a Notion or Google page anyone with the link can open: any project reader.
 * - the workspace's own repository: any person who reads the workspace.
 * - everything else: only through the viewer's own connectors
 *   (`viewer.callConnector`), which decide exactly as a connector call does.
 * A link nothing may read answers null, the same as one that does not exist.
 */

export type LinkStateType =
  | 'open' | 'draft' | 'merged' | 'closed'
  | 'triage' | 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';

export interface LinkPerson { name: string; avatar_url: string | null }

export interface LinkDetails {
  kind: 'pull_request' | 'issue' | 'commit' | 'repository' | 'account' | 'linear_issue' | 'notion_page' | 'google_file' | 'slack_message' | 'slack_conversation';
  title: string;
  /** Where it is in its app, when the URL does not say: a Notion path, a Slack channel. */
  place: string | null;
  description: string | null;
  state: { type: LinkStateType; name: string | null } | null;
  author: LinkPerson | null;
  assignee: LinkPerson | null;
  created_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  language: string | null;
  stars: number | null;
}

export type LinkTarget =
  | { app: 'github'; kind: 'pull_request' | 'issue'; owner: string; repo: string; number: number }
  | { app: 'github'; kind: 'commit'; owner: string; repo: string; sha: string }
  | { app: 'github'; kind: 'repository'; owner: string; repo: string }
  | { app: 'github'; kind: 'account'; owner: string }
  | { app: 'linear'; kind: 'linear_issue'; id: string }
  /** `page`: the address itself, since a page published on its own site reads only there. */
  | { app: 'notion'; kind: 'notion_page'; id: string; page: string }
  | { app: 'google'; kind: 'google_file'; id: string; page: string }
  /** `thread`: the root's `ts`, for a reply. */
  | { app: 'slack'; kind: 'slack_message'; channel: string; ts: string; thread: string | null }
  | { app: 'slack'; kind: 'slack_conversation'; channel: string };

const OWNER = '[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})';
const REPO = '[a-zA-Z0-9._-]{1,100}';
const NUMBERED = new RegExp(`^/(${OWNER})/(${REPO})/(pull|issues)/([1-9]\\d{0,8})(?:/(?:files|commits|checks))?/?$`);
const COMMIT = new RegExp(`^/(${OWNER})/(${REPO})/commit/([a-f0-9]{7,40})/?$`);
const REPOSITORY = new RegExp(`^/(${OWNER})(?:/(${REPO}))?/?$`);
const LINEAR_ISSUE = /^\/[^/]+\/issue\/([a-zA-Z][a-zA-Z0-9]{0,9}-[1-9]\d{0,8})(?:\/[^/]+)?\/?$/;

/** notion.so, notion.com and its `app.` host, and pages published on a `notion.site`. */
const NOTION_HOST = /^(?:(?:[a-z0-9-]+\.)?notion\.so|(?:app\.|www\.)?notion\.com|[a-z0-9-]+\.notion\.site)$/;
const NOTION_PAGE = /(?:^|[/-])([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/;
const GOOGLE_DOC = /^\/(?:document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{15,100})(?:\/[a-z]*)?\/?$/;
const GOOGLE_DRIVE = /^\/(?:file\/(?:u\/\d+\/)?d|drive\/(?:u\/\d+\/)?folders)\/([a-zA-Z0-9_-]{15,100})(?:\/[a-z]*)?\/?$/;
const SLACK_HOST = /^(?:[a-z0-9-]+\.)+slack\.com$/;
const SLACK_MESSAGE = /^\/archives\/([A-Z0-9]{2,20})\/p(\d{10})(\d{6})\/?$/;
const SLACK_CONVERSATION = /^\/client\/T[A-Z0-9]+\/([CDG][A-Z0-9]{1,20})\/?$/;
const SLACK_TS = /^\d{10}\.\d{6}$/;

/** The record a URL names, or null for any other page. `URL` resolves `.` and `..`, so no segment climbs the API path. */
export function parseLinkTarget(href: string): LinkTarget | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (url.hostname === 'linear.app') {
    const id = LINEAR_ISSUE.exec(url.pathname)?.[1];
    return id ? { app: 'linear', kind: 'linear_issue', id: id.toUpperCase() } : null;
  }
  const page = `${url.origin}${url.pathname}`;
  if (NOTION_HOST.test(url.hostname)) {
    const id = NOTION_PAGE.exec(url.pathname)?.[1];
    return id ? { app: 'notion', kind: 'notion_page', id: id.replaceAll('-', ''), page } : null;
  }
  if (url.hostname === 'docs.google.com' || url.hostname === 'drive.google.com') {
    const id = (url.hostname === 'docs.google.com' ? GOOGLE_DOC : GOOGLE_DRIVE).exec(url.pathname)?.[1];
    return id ? { app: 'google', kind: 'google_file', id, page } : null;
  }
  if (SLACK_HOST.test(url.hostname)) {
    const message = SLACK_MESSAGE.exec(url.pathname);
    if (message) {
      const ts = `${message[2]}.${message[3]}`;
      const thread = url.searchParams.get('thread_ts');
      return { app: 'slack', kind: 'slack_message', channel: message[1]!, ts, thread: thread && SLACK_TS.test(thread) && thread !== ts ? thread : null };
    }
    const channel = url.hostname === 'app.slack.com' ? SLACK_CONVERSATION.exec(url.pathname)?.[1] : undefined;
    return channel ? { app: 'slack', kind: 'slack_conversation', channel } : null;
  }
  if (url.hostname !== 'github.com') return null;
  const numbered = NUMBERED.exec(url.pathname);
  if (numbered) {
    return {
      app: 'github',
      kind: numbered[3] === 'pull' ? 'pull_request' : 'issue',
      owner: numbered[1]!,
      repo: numbered[2]!,
      number: Number(numbered[4]),
    };
  }
  const commit = COMMIT.exec(url.pathname);
  if (commit) return { app: 'github', kind: 'commit', owner: commit[1]!, repo: commit[2]!, sha: commit[3]! };
  const repository = REPOSITORY.exec(url.pathname);
  if (!repository) return null;
  if (!repository[2]) return { app: 'github', kind: 'account', owner: repository[1]! };
  return { app: 'github', kind: 'repository', owner: repository[1]!, repo: repository[2] };
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;

/** Control, bidi and zero-width characters: outside text may not reorder a card. */
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
function text(value: unknown, max = 300): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').replace(INVISIBLE, '').trim();
  return clean ? clean.slice(0, max) : null;
}
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
const time = (value: unknown): string | null =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;

/** The hosts these apps serve avatars from. Any other address is dropped. */
const AVATAR_HOSTS = new Set(['avatars.githubusercontent.com', 'public.linear.app', 'lh3.googleusercontent.com', 'avatars.slack-edge.com']);
function avatar(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && AVATAR_HOSTS.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

/** A GitHub user, a Linear user, or the bare name an MCP server writes. */
function person(value: unknown): LinkPerson | null {
  const from = record(value);
  const name = from ? (text(from.login, 100) ?? text(from.displayName, 100) ?? text(from.name, 100)) : text(value, 100);
  return name ? { name, avatar_url: avatar(from?.avatar_url ?? from?.avatarUrl) } : null;
}

const EMPTY = {
  place: null, description: null, state: null, author: null, assignee: null, created_at: null, updated_at: null, closed_at: null,
  additions: null, deletions: null, changed_files: null, language: null, stars: null,
} satisfies Partial<LinkDetails>;

function githubState(from: Json, kind: 'pull_request' | 'issue'): LinkStateType {
  if (from.state !== 'closed') return from.draft === true ? 'draft' : 'open';
  if (kind === 'pull_request') return from.merged === true || time(from.merged_at) ? 'merged' : 'closed';
  return from.state_reason === 'not_planned' || from.state_reason === 'duplicate' ? 'canceled' : 'completed';
}

/** GitHub's own answer for the target as a card shows it. Null when it is not that record. */
export function githubDetails(target: Extract<LinkTarget, { app: 'github' }>, value: unknown): LinkDetails | null {
  const from = record(value);
  if (!from) return null;
  if (target.kind === 'pull_request' || target.kind === 'issue') {
    const title = text(from.title);
    if (!title || from.number !== target.number) return null;
    return {
      ...EMPTY,
      kind: target.kind,
      title,
      state: { type: githubState(from, target.kind), name: null },
      author: person(from.user),
      created_at: time(from.created_at),
      updated_at: time(from.updated_at),
      closed_at: time(from.merged_at) ?? time(from.closed_at),
      additions: count(from.additions),
      deletions: count(from.deletions),
      changed_files: count(from.changed_files),
    };
  }
  if (target.kind === 'commit') {
    const commit = record(from.commit);
    const message = typeof commit?.message === 'string' ? text(commit.message.split('\n')[0]) : null;
    if (!message) return null;
    const signed = record(commit?.author);
    const stats = record(from.stats);
    return {
      ...EMPTY,
      kind: 'commit',
      title: message,
      // A commit by an address no GitHub account owns has no `author`, only the name in Git.
      author: person(from.author) ?? person(signed?.name),
      created_at: time(signed?.date),
      additions: count(stats?.additions),
      deletions: count(stats?.deletions),
      // GitHub returns at most 300 files: a full page is not a count.
      changed_files: Array.isArray(from.files) && from.files.length < 300 ? from.files.length : null,
    };
  }
  if (target.kind === 'repository') {
    const title = text(from.full_name);
    return title
      ? { ...EMPTY, kind: 'repository', title, description: text(from.description), updated_at: time(from.pushed_at), language: text(from.language, 50), stars: count(from.stargazers_count) }
      : null;
  }
  const login = text(from.login, 100);
  return login
    ? { ...EMPTY, kind: 'account', title: text(from.name, 100) ?? login, description: text(from.bio) ?? text(from.description), author: person(from) }
    : null;
}

const LINEAR_STATES = new Set<LinkStateType>(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled']);

/** A Linear issue from a connector: Linear's GraphQL shape, or the flat one its MCP server writes. */
export function linearDetails(id: string, value: unknown): LinkDetails | null {
  const from = record(value);
  const title = text(from?.title);
  if (!from || !title) return null;
  // `identifier` in GraphQL. The MCP server writes the identifier as `id`.
  const identifier = text(from.identifier) ?? text(from.id);
  if (identifier?.toUpperCase() !== id) return null;
  const state = record(from.state);
  const type = (text(state?.type) ?? text(from.statusType)) as LinkStateType | null;
  const name = text(state?.name, 50) ?? text(from.status, 50);
  return {
    ...EMPTY,
    kind: 'linear_issue',
    title,
    // `duplicate` and any state type Linear adds later still show their name, without a tone.
    state: name ? { type: type && LINEAR_STATES.has(type) ? type : 'unstarted', name } : null,
    assignee: person(from.assignee),
    created_at: time(from.createdAt),
    updated_at: time(from.updatedAt),
    closed_at: time(from.completedAt) ?? time(from.canceledAt),
  };
}

/** The record inside a connector's answer: bare, in a provider envelope, or as MCP text content. */
export function connectorRecord(
  output: unknown,
  isIt: (from: Json) => boolean = (from) => typeof from.title === 'string',
  depth = 0,
): Json | null {
  if (depth > 4) return null;
  if (typeof output === 'string') {
    try {
      return connectorRecord(JSON.parse(output), isIt, depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(output)) return connectorRecord(record(output[0])?.text, isIt, depth + 1);
  const from = record(output);
  if (!from) return null;
  if (isIt(from)) return from;
  for (const key of ['result', 'issue', 'data', 'response_data', 'structuredContent', 'content']) {
    if (from[key] !== undefined && from[key] !== null) {
      const inner = connectorRecord(from[key], isIt, depth + 1);
      if (inner) return inner;
    }
  }
  return null;
}

/** A Notion page: what the MCP server's `fetch` answers, or Notion's own page object. */
export function notionDetails(id: string, output: unknown): LinkDetails | null {
  const from = connectorRecord(output, (value) => typeof value.title === 'string' || value.object === 'page');
  if (!from || !`${text(from.id) ?? ''} ${text(from.url) ?? ''}`.replaceAll('-', '').includes(id)) return null;
  const named = Object.values(record(from.properties) ?? {}).map(record).find((property) => property?.type === 'title')?.title;
  const title = text(from.title) ?? (Array.isArray(named) ? text(named.map((part) => record(part)?.plain_text ?? '').join('')) : null);
  if (!title) return null;
  return {
    ...EMPTY,
    kind: 'notion_page',
    title,
    place: text(from.path, 200),
    created_at: time(from.created_time),
    updated_at: time(from.page_last_edited_at) ?? time(from.last_edited_time),
  };
}

/** A file in Google Drive, from Drive's own file record. */
export function googleDetails(id: string, output: unknown): LinkDetails | null {
  const from = connectorRecord(output, (value) => typeof value.name === 'string' && value.id === id);
  const title = text(from?.name);
  if (!from || !title) return null;
  const owner = Array.isArray(from.owners) ? record(from.owners[0]) : null;
  return {
    ...EMPTY,
    kind: 'google_file',
    title,
    description: text(from.description),
    author: owner ? person({ name: owner.displayName, avatar_url: owner.photoLink }) : null,
    created_at: time(from.createdTime),
    updated_at: time(from.modifiedTime),
  };
}

/** Slack writes links, people and channels as `<address|label>`, and escapes `&`, `<` and `>`. */
function slackText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return text(
    value
      .replace(/<([@#!]?)([^<>|]*)(?:\|([^<>]*))?>/g, (_, mark: string, address: string, label?: string) =>
        mark === '' ? label || address : `${mark === '#' ? '#' : '@'}${label || (mark === '!' ? address : '…')}`)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'),
  );
}

type SlackTarget = Extract<LinkTarget, { app: 'slack' }>;
const slackTime = (ts: string): string => new Date(Number(ts) * 1000).toISOString();

/** The one message in Slack's `messages`, or in the text its MCP server writes for a thread's root. */
function slackMessage(target: Extract<LinkTarget, { kind: 'slack_message' }>, output: unknown) {
  const messages = connectorRecord(output, (from) => Array.isArray(from.messages) || typeof from.messages === 'string')?.messages;
  if (typeof messages === 'string') {
    const said = /(?:^|\n)THREAD: ([\s\S]+?) \[([^[\]<>\n]+) <[^<>\n]*>\](?:\n|$)/.exec(messages);
    const channel = /^Channel: (#?[^\s(]+) \(/.exec(messages)?.[1] ?? null;
    return said ? { said: slackText(said[1]), name: text(said[2], 100), user: null, place: channel?.startsWith('#') ? channel : null } : null;
  }
  const message = (Array.isArray(messages) ? messages : []).map(record).find((each) => each?.ts === target.ts);
  return message
    ? { said: slackText(message.text), name: text(message.username, 100) ?? text(record(message.bot_profile)?.name, 100), user: text(message.user, 30), place: null }
    : null;
}

/** A Slack message with who wrote it and its channel, or a channel with its topic. Each part is its own read. */
async function slackDetails(target: SlackTarget, call: (read: ConnectorRead) => Promise<unknown>): Promise<LinkDetails | null> {
  const ask = (action: string, args: Record<string, unknown>) => call({ app: 'slack', action, args }).catch(() => null);
  const channelOf = async () => {
    const from = record(connectorRecord(await ask('channel_info', { channel: target.channel }), (value) => record(value.channel) !== null)?.channel);
    const name = text(from?.name, 100);
    return from && name && from.is_im !== true && from.is_mpim !== true ? { from, name: `#${name}` } : null;
  };
  if (target.kind === 'slack_conversation') {
    const channel = await channelOf();
    if (!channel) return null;
    return { ...EMPTY, kind: target.kind, title: channel.name, description: slackText(record(channel.from.topic)?.value) ?? slackText(record(channel.from.purpose)?.value) };
  }
  const { channel, ts, thread } = target;
  const message =
    slackMessage(target, await (thread
      ? ask('get_thread', { channel, ts: thread, limit: 100 })
      : ask('get_history', { channel, latest: ts, oldest: ts, inclusive: true, limit: 1 }))) ??
    (thread ? null : slackMessage(target, await ask('slack_read_thread', { channel_id: channel, message_ts: ts, limit: 1, response_format: 'concise' })));
  if (!message?.said) return null;
  const [member, where] = await Promise.all([
    message.user && !message.name ? ask('user_info', { user: message.user }) : null,
    message.place ? null : channelOf(),
  ]);
  const user = record(connectorRecord(member, (value) => record(value.user) !== null)?.user);
  const profile = record(user?.profile);
  const name = message.name ?? text(profile?.display_name, 100) ?? text(profile?.real_name, 100) ?? text(user?.real_name, 100);
  return {
    ...EMPTY,
    kind: target.kind,
    title: message.said,
    place: message.place ?? where?.name ?? null,
    author: name ? person({ name, avatar_url: profile?.image_72 }) : null,
    created_at: slackTime(ts),
  };
}

/** What a Notion or Google page says to anyone with its link. An app's own front or sign-in page names no record. */
export function pageDetails(target: Extract<LinkTarget, { app: 'notion' | 'google' }>, meta: LinkMeta | null): LinkDetails | null {
  const title = text(meta?.title);
  if (!title || !meta?.siteName?.startsWith(target.app === 'notion' ? 'Notion' : 'Google')) return null;
  if (target.app === 'notion' && /^Notion(?:$| [|–—-])/.test(title)) return null;
  // Google writes no description tag of its own. Notion fills one in with its own words.
  return { ...EMPTY, kind: target.kind, title, description: target.app === 'google' ? text(meta.description) : null };
}

/** One connector read that answers a target, by the action names these apps' connectors have. */
export interface ConnectorRead { app: LinkTarget['app']; action: string; args: Record<string, unknown> }

export function connectorReads(target: LinkTarget): ConnectorRead[] {
  if (target.app === 'linear') {
    return [
      { app: 'linear', action: 'get_linear_issue', args: { issue_id: target.id } },
      { app: 'linear', action: 'get_issue', args: { id: target.id } },
    ];
  }
  if (target.app === 'notion') {
    return [
      { app: 'notion', action: 'fetch', args: { id: target.id } },
      { app: 'notion', action: 'notion-fetch', args: { id: target.id } },
      { app: 'notion', action: 'retrieve_page', args: { page_id: target.id } },
    ];
  }
  if (target.app === 'google') {
    const args = { fileId: target.id, fields: 'id,name,description,createdTime,modifiedTime,owners(displayName,photoLink)' };
    return ['get_file_metadata', 'get_docs_drive_file_metadata', 'get_drive_file_metadata'].map((action) => ({ app: 'google', action, args }));
  }
  if (target.app === 'slack') return [];
  const { owner } = target;
  if (target.kind === 'pull_request') {
    return [
      { app: 'github', action: 'get_a_pull_request', args: { owner, repo: target.repo, pull_number: target.number } },
      { app: 'github', action: 'pull_request_read', args: { method: 'get', owner, repo: target.repo, pullNumber: target.number } },
    ];
  }
  if (target.kind === 'issue') {
    return [
      { app: 'github', action: 'get_an_issue', args: { owner, repo: target.repo, issue_number: target.number } },
      { app: 'github', action: 'issue_read', args: { method: 'get', owner, repo: target.repo, issue_number: target.number } },
    ];
  }
  return [];
}

const TIMEOUT_MS = 5_000;

/** One GitHub API read. Null for every failure: a card without details is the answer, never an error. */
export async function readGitHub(path: string, token: string | null, fetchImpl: typeof fetch = fetch): Promise<Json | null> {
  const request = (auth: string | null) =>
    fetchImpl(`${GITHUB_API}${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'kortix-api',
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  try {
    let res = await request(token);
    // A public record reads without a token when GitHub rejects this one.
    if (token && (res.status === 401 || res.status === 403)) res = await request(null);
    return res.ok ? record(await res.json()) : null;
  } catch {
    return null;
  }
}

function githubPath(target: Extract<LinkTarget, { app: 'github' }>): string {
  if (target.kind === 'account') return `/users/${target.owner}`;
  const repo = `/repos/${target.owner}/${target.repo}`;
  if (target.kind === 'pull_request') return `${repo}/pulls/${target.number}`;
  if (target.kind === 'issue') return `${repo}/issues/${target.number}`;
  if (target.kind === 'commit') return `${repo}/commits/${target.sha}`;
  return repo;
}

/** A record GitHub itself marks public. Accounts are always public. */
async function publicGitHub(target: Extract<LinkTarget, { app: 'github' }>, fetchImpl: typeof fetch): Promise<LinkDetails | null> {
  const token = config.GITHUB_TOKEN ?? null;
  const value = await readGitHub(githubPath(target), token, fetchImpl);
  if (!value) return null;
  if (target.kind !== 'account') {
    const holder = target.kind === 'repository'
      ? value
      : target.kind === 'pull_request'
        ? record(record(value.base)?.repo)
        : await readGitHub(`/repos/${target.owner}/${target.repo}`, token, fetchImpl);
    // Fails closed: the server's token may reach private repositories the viewer may not.
    if (holder?.private !== false) return null;
  }
  return githubDetails(target, value);
}

export interface LinkViewer {
  /** Keys the cache: what one person may read is never another's answer. */
  key: string;
  /** The workspace's own GitHub repository and a token for it. */
  ownRepo?: () => Promise<{ owner: string; repo: string; token: string } | null>;
  /** Reads a page's own tags, as the page shows them to anyone. */
  readPage?: (url: string) => Promise<LinkMeta>;
  /** One read through the viewer's own connector. Undefined: this request may not use connectors. */
  callConnector?: (read: ConnectorRead) => Promise<unknown>;
}

const CACHE_MS = 60_000;
const CACHE_MAX = 1_000;
// replica-local: a one-minute cache of link records; a miss on another replica reads again.
const cache = new Map<string, { at: number; value: Promise<LinkDetails | null> }>();

function cached(key: string, load: () => Promise<LinkDetails | null>): Promise<LinkDetails | null> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = load().catch(() => null);
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return value;
}

/** Cheapest and least private first: public, the workspace's own repository, then the viewer's connectors. */
export async function readLinkDetails(
  url: string,
  viewer: LinkViewer,
  fetchImpl: typeof fetch = fetch,
): Promise<LinkDetails | null> {
  const target = parseLinkTarget(url);
  if (!target) return null;
  const id = JSON.stringify(target);
  if (target.app === 'github') {
    const open = await cached(`public:${id}`, () => publicGitHub(target, fetchImpl));
    if (open) return open;
    if (target.kind !== 'account' && viewer.ownRepo) {
      const own = await cached(`own:${viewer.key}:${id}`, async () => {
        const repo = await viewer.ownRepo!();
        const same = repo && repo.owner.toLowerCase() === target.owner.toLowerCase() && repo.repo.toLowerCase() === target.repo.toLowerCase();
        return same ? githubDetails(target, await readGitHub(githubPath(target), repo.token, fetchImpl)) : null;
      });
      if (own) return own;
    }
  }
  const open = target.app === 'notion' || target.app === 'google'
    ? cached(`public:${id}`, async () => (viewer.readPage ? pageDetails(target, await viewer.readPage(target.page)) : null))
    : null;
  const call = viewer.callConnector;
  const own = call ? await cached(`connector:${viewer.key}:${id}`, () => connectorDetails(target, call)) : null;
  // The connector knows more about the same record: when it changed, whose it is.
  return own ?? (await open);
}

async function connectorDetails(target: LinkTarget, call: (read: ConnectorRead) => Promise<unknown>): Promise<LinkDetails | null> {
  if (target.app === 'slack') return slackDetails(target, call);
  for (const read of connectorReads(target)) {
    const output = await call(read).catch(() => null);
    const details =
      target.app === 'linear' ? linearDetails(target.id, connectorRecord(output))
        : target.app === 'notion' ? notionDetails(target.id, output)
          : target.app === 'google' ? googleDetails(target.id, output)
            : githubDetails(target, connectorRecord(output));
    if (details) return details;
  }
  return null;
}
