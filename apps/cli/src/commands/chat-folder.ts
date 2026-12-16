/**
 * `kortix board folder` — an agent files its session in a folder of its chat
 * (workspace flag `kortix_v2_ux`).
 *
 * Sessions on one subject share a folder, and the person's session lists show
 * them together. A thread's session files its whole thread; a task session
 * files only itself, and a task it starts later takes its folder. The caller
 * is the chat session, or a task session of that chat, with its own token:
 *
 * - `PUT /workspaces/:id/sessions/:sid/chat-folder` `{ name }` → `{ folder, sessions }`
 *   (`name: null` takes the session out of its folder).
 * - `GET` on the same path → `{ folder, folders: [{ name, sessions }] }`, newest first.
 */
import {
  type CtxOpts,
  emitJson,
  fail,
  ownSessionContext,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { enabledFeatureFlags, featureOffMessage, featureShown } from '../feature-flags.ts';
import { C, status } from '../style.ts';
import { terminalName } from '../terminal-text.ts';
import { ownSessionId } from './chat.ts';

const FLAG = 'kortix_v2_ux';
/** `BOT_FOLDER_NAME_MAX` in packages/api-contract/src/bots.ts. */
const NAME_MAX = 60;
/** Words that list the folders instead of naming one. */
const LIST = new Set(['ls', 'list']);
/** Words an agent types to take a session out of its folder: `--clear` does that. */
const NOT_A_NAME = new Set(['rm', 'remove', 'delete', 'clear', 'unset', 'cancel']);

/** The answer of the folder write. */
export interface FolderSet {
  /** The folder as stored: the chat's spelling when it held the name in another case; null: none. */
  folder: string | null;
  /** How many sessions of the chat the folder lists now. */
  sessions: number;
}

/** The answer of the folder read: this session's folder and every folder of its chat, newest first. */
export interface FolderList {
  folder: string | null;
  folders: Array<{ name: string; sessions: number }>;
}

/** A folder name as the API stores it: whitespace runs collapse and the ends are trimmed. Pure. */
export function folderName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

const sessionsWord = (count: number) => `${count} session${count === 1 ? '' : 's'}`;

/** What the agent reads after a write. Pure. */
export function renderFolderSet(answer: FolderSet): string {
  if (answer.folder === null) return `${status.ok('This session is in no folder now.')}\n`;
  const count = answer.sessions > 0 ? ` It holds ${sessionsWord(answer.sessions)} of this chat.` : '';
  return `${status.ok(`Filed in "${terminalName(answer.folder)}".${count}`)}\n`;
}

/** The chat's folders, newest first, with this session's own. Pure. */
export function renderFolders(answer: FolderList): string {
  const own = answer.folder === null ? 'This session is in no folder.' : `This session is in "${terminalName(answer.folder)}".`;
  if (answer.folders.length === 0) {
    return `  ${own}\n  ${C.dim}This chat has no folders yet. File this session with kortix board folder "<name>".${C.reset}\n`;
  }
  const width = Math.max(...answer.folders.map((folder) => terminalName(folder.name).length));
  const rows = answer.folders.map((folder) => `  ${terminalName(folder.name).padEnd(width)}  ${C.dim}${sessionsWord(folder.sessions)}${C.reset}`);
  return [`  ${own}`, '', ...rows, ''].join('\n');
}

export async function runBoardFolder(argv: string[]): Promise<number> {
  const rest = [...argv];
  // After `--` every word is the name, a leading dash too.
  const separator = rest.indexOf('--');
  const tail = separator < 0 ? [] : rest.splice(separator).slice(1);
  let flags: { project?: string; host?: string };
  let clear = false;
  let json = false;
  try {
    flags = { project: takeFlagValue(rest, ['--project', '--workspace']), host: takeFlagValue(rest, ['--host']) };
    clear = takeFlagBool(rest, ['--clear']);
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const unknown = rest.find((arg) => /^-[^\s]+$/.test(arg));
  if (unknown) return fail(`Unknown option ${unknown}. Run \`kortix board --help\`. A name that starts with a dash goes after --.`);
  rest.push(...tail);

  // Every input is checked before any request.
  const example = 'kortix board folder "<1-3 words>"';
  const listing = !clear && (rest.length === 0 || (rest.length === 1 && separator < 0 && LIST.has(rest[0]!.toLowerCase())));
  let name: string | null = null;
  if (clear) {
    if (rest.length > 0) return fail('Pass a folder name or --clear, not both.');
  } else if (!listing) {
    if (rest.length > 1) return fail(`Pass the name as one quoted argument: ${example}.`);
    name = folderName(rest[0]!);
    if (!name) return fail(`The folder name is empty: ${example}.`);
    if (separator < 0 && NOT_A_NAME.has(name.toLowerCase())) {
      return fail(`kortix board folder has no "${name}": --clear takes this session out of its folder. To use it as a name, put it after --.`);
    }
    const length = [...name].length;
    if (length > NAME_MAX) return fail(`The folder name has ${length} characters; at most ${NAME_MAX}. Name the subject in 1-3 words.`);
  }

  const own = await ownSessionId(flags.host);
  if (!own) return fail('Only an agent files a session, from its chat session or a task session (KORTIX_SESSION_ID).');
  const ctxOpts: CtxOpts = own.projectId
    ? { projectArg: flags.project ?? own.projectId, hostArg: flags.host, envPin: !flags.project && !flags.host }
    : ownSessionContext(own.sessionId, { projectArg: flags.project, hostArg: flags.host });
  const flagArgs = [...(ctxOpts.projectArg ? ['--workspace', ctxOpts.projectArg] : []), ...(flags.host ? ['--host', flags.host] : [])];
  const enabled = await enabledFeatureFlags(flagArgs);
  if (enabled !== null && !featureShown(FLAG, enabled)) {
    process.stderr.write(`${status.err(featureOffMessage('`kortix board folder`', FLAG, enabled))}\n`);
    return 1;
  }

  const ctx = await resolveProjectContext(ctxOpts);
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  const path = `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(own.sessionId)}/chat-folder`;
  try {
    if (listing) {
      const answer = await client.get<FolderList>(path);
      if (json) emitJson(answer);
      else process.stdout.write(renderFolders(answer));
      return 0;
    }
    const answer = await client.put<FolderSet>(path, { name });
    if (json) emitJson(answer);
    else process.stdout.write(renderFolderSet(answer));
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
