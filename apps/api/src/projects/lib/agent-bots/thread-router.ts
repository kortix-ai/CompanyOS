/**
 * The thread router of the decoupled agent chat (flag `kortix_v2_ux`): which
 * thread a plain message (`continue_thread`, no `thread_root_id`) joins once
 * the Agent has answered the chat's last thread. The spec is
 * `.agents/skills/kortix-bot/references/decoupled-chat.md`.
 *
 *   the last thread is unanswered  → the message joins it, no call (threads.ts, the burst rule)
 *   else, the router is on         → one call to a judgment model over the chat's newest threads
 *     it continues one, clearly    → that thread, however old, also while its worker is at work
 *     it is a new piece of work    → a new thread
 *     small talk, or no clear call → the time rules of threads.ts decide
 *   the router is off, slow, wrong → the time rules of threads.ts decide
 *
 * The model is TypeSafe's Jev: it returns probabilities for questions the code
 * asks, never text. The code owns the candidates, the thresholds and the pick,
 * and a pick is only ever one of the threads it sent. The router is off
 * without `TYPESAFE_API_KEY`, and for an account inside the EU data boundary:
 * the service runs in the US only.
 *
 * In prod it also waits for the vendor's subprocessor row to take effect.
 *
 * Nothing here throws into a post, and nothing here logs a message, a topic
 * or the model's answer: ids, numbers and the vendor's status only.
 */
import { SUBPROCESSORS_CORE, SUBPROCESSORS_OPTIONAL, subprocessorEffectiveDate } from '@kortix/shared/subprocessors';
import { agentChatMessages, agentChatRuns } from '@kortix/db/schema';
import { genuiToMarkdown } from '@kortix/sdk/genui';
import { sql } from 'drizzle-orm';
import { accountDataBoundary } from '../../../accounts/data-boundary-core';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { loggedError } from './types';

/** The pinned model: an alias such as `jev-latest` can change its answers under a threshold. */
export const THREAD_ROUTER_MODEL = 'jev-1.16.0';
/** The whole call, connect to last byte. A post never waits longer for its thread. */
export const THREAD_ROUTER_TIMEOUT_MS = 1_500;
/** The vendor's row in the subprocessor list starts with this name. */
export const THREAD_ROUTER_SUBPROCESSOR = 'TypeSafe';
/** Messages scanned, newest first, to find the chat's newest threads. */
const ROUTER_SCAN = 300;

/** Threads the model sees at most, newest first. */
export const ROUTER_THREADS_MAX = 5;
/** A thread older than this is no candidate. */
export const ROUTER_THREAD_AGE_MAX_MS = 14 * 24 * 60 * 60_000;
/** Newest messages of one thread the model sees. */
export const ROUTER_THREAD_MESSAGES = 3;
/** The longest quoted message, topic and new message. */
export const ROUTER_QUOTE_CHARS = 280;
export const ROUTER_TOPIC_CHARS = 120;
export const ROUTER_TEXT_CHARS = 2_000;
/** File names of the new message the model sees. */
const ROUTER_FILES_MAX = 5;

/** The message continues a thread at or above this probability, and is new work at or below {@link ROUTER_NEW_MAX}. */
export const ROUTER_JOIN_MIN = 0.5;
export const ROUTER_NEW_MAX = 0.3;
/** With several candidates, the picked thread's share of the probability. */
export const ROUTER_PICK_MIN = 0.6;
/** A message this likely to need no work of its own is small talk: it starts no thread while the chat has one to reuse. */
export const ROUTER_LIGHT_MIN = 0.7;

export type RouterThreadStatus = 'working' | 'done' | 'stopped';

/** One thread the router may pick. */
export interface RouterThread {
  /** The thread's root message id. Never sent to the model. */
  root: string;
  /** What the thread is about: its first message, else its worker's title. */
  topic: string;
  status: RouterThreadStatus;
  /** Since the thread's newest message. */
  idleMs: number;
  /** The thread's newest messages as quoted lines, oldest first. */
  latest: string[];
}

export interface RouterInput {
  text: string;
  fileNames: string[];
  /** Newest first, at most {@link ROUTER_THREADS_MAX}. */
  threads: RouterThread[];
}

/** What the model answered, validated. */
export interface RouterJudgment {
  /** Probability that the message continues one of the threads. */
  continues: number;
  /** Probability that the message needs no work of its own. */
  light: number;
  /** The thread it fits best and that thread's share; the only thread with share 1 when one was sent. */
  pick: { root: string; p: number };
}

export type RouterDecision =
  /** Join this thread. */
  | { kind: 'thread'; root: string }
  /** Start a new thread. */
  | { kind: 'new' }
  /** Small talk: the time rules decide, and where they would start a thread it joins the newest one instead. */
  | { kind: 'light'; root: string }
  /** No clear call: the time rules decide. */
  | { kind: 'rules' };

/** The option name of the thread at `index`: `A`, `B`, … The model sees these, never an id. Pure. */
export function routerThreadKey(index: number): string {
  return String.fromCharCode(65 + index);
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** "3 minutes ago", for the model. Pure. */
export function routerAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

const STATUS_WORDS: Readonly<Record<RouterThreadStatus, string>> = {
  working: 'the agent is working on it now',
  done: 'the agent answered',
  stopped: 'the agent stopped before it finished',
};

/**
 * The request body of one router call (`POST /v1/systemone`): the state the
 * model reads and the questions it answers. Three judgments over the same
 * state, asked together: whether the message continues any thread, whether it
 * needs work of its own, and (with two threads or more) which thread. A
 * yes-or-no question beside the choice, not a "none of these" option: an extra
 * option competes with the real ones for probability. Pure.
 */
export function routerRequest(model: string, input: RouterInput): Record<string, unknown> {
  const threads: Record<string, unknown> = {};
  const options: Record<string, string> = {};
  input.threads.forEach((thread, index) => {
    const key = routerThreadKey(index);
    threads[key] = {
      topic: clip(thread.topic, ROUTER_TOPIC_CHARS),
      status: STATUS_WORDS[thread.status],
      last_active: routerAge(thread.idleMs),
      latest_messages: thread.latest.slice(-ROUTER_THREAD_MESSAGES).map((line) => clip(line, ROUTER_QUOTE_CHARS)),
    };
    options[key] = `\`message\` belongs to the work or talk of \`threads.${key}\`.`;
  });
  const files = input.fileNames.slice(0, ROUTER_FILES_MAX).map((name) => clip(name, ROUTER_TOPIC_CHARS));
  return {
    model,
    state: {
      message: clip(input.text, ROUTER_TEXT_CHARS) || '(no text)',
      ...(files.length > 0 ? { attached_files: files } : {}),
      threads,
    },
    questions: {
      continues: {
        type: 'noul',
        instructions:
          'A person chats with an AI agent. `threads` are their earlier threads with it. Does the new `message` continue one of these threads?',
        criteria: {
          true: 'The message follows up on a thread, corrects or changes its result, answers a question the agent asked there, asks about its work, asks for the same work again, or cannot be understood without it.',
          false: 'The message is a new, self-contained request or topic that none of the threads is about.',
        },
      },
      light: {
        type: 'noul',
        instructions: 'Can the agent answer the new `message` in one or two sentences, with no tools, files, research or building?',
        criteria: {
          true: 'A greeting, thanks, an acknowledgement, small talk, or a quick question answered from general knowledge or from the chat itself.',
          false: 'A task or question that needs tools, files, connected accounts, research, writing or building.',
        },
      },
      ...(input.threads.length > 1
        ? {
            thread: {
              type: 'choice',
              instructions: 'Which thread in `threads` is the new `message` most likely a part of?',
              criteria: options,
            },
          }
        : {}),
    },
  };
}

function probability(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * The model's answer to {@link routerRequest} for `threads`, or null when any
 * part of it is missing, out of range, or names a thread that was not sent.
 * Pure.
 */
export function routerJudgment(body: unknown, threads: readonly RouterThread[]): RouterJudgment | null {
  const answers = record(record(body)?.answers);
  if (!answers || threads.length === 0) return null;
  const continues = probability(record(answers.continues)?.noul);
  const light = probability(record(answers.light)?.noul);
  if (continues === null || light === null) return null;
  if (threads.length === 1) return { continues, light, pick: { root: threads[0]!.root, p: 1 } };
  const thread = record(answers.thread);
  const choice = typeof thread?.choice === 'string' ? thread.choice : null;
  const index = choice ? threads.findIndex((_, i) => routerThreadKey(i) === choice) : -1;
  const p = choice ? probability(record(thread?.probabilities)?.[choice]) : null;
  if (index < 0 || p === null) return null;
  return { continues, light, pick: { root: threads[index]!.root, p } };
}

/**
 * Where a message goes, from the model's judgment. A thread only on a clear
 * yes with a clear pick; a new thread only on a clear no for a message that
 * needs work of its own. Small talk reuses the newest thread (`newest`) where
 * the time rules would start one. Everything else is left to the time rules:
 * doubt never moves a message.
 * Pure.
 */
export function routerDecision(judgment: RouterJudgment, newest?: string): RouterDecision {
  if (judgment.continues >= ROUTER_JOIN_MIN) {
    return judgment.pick.p >= ROUTER_PICK_MIN ? { kind: 'thread', root: judgment.pick.root } : { kind: 'rules' };
  }
  if (judgment.continues <= ROUTER_NEW_MAX && judgment.light < ROUTER_LIGHT_MIN) return { kind: 'new' };
  // Small talk needs no worker of its own: it reuses the newest thread's.
  if (judgment.light >= ROUTER_LIGHT_MIN && newest) return { kind: 'light', root: newest };
  return { kind: 'rules' };
}

/**
 * On prod the vendor may read customer text only from its subprocessor row's
 * effective date (DPA section 7.3: 30 days' notice; the `compliance` skill),
 * so without a row prod never calls it. Other environments hold synthetic
 * data. Pure.
 */
export function threadRouterNoticeServed(env: string, today: string): boolean {
  if (env !== 'prod') return true;
  const row = [...SUBPROCESSORS_CORE, ...SUBPROCESSORS_OPTIONAL].find((r) => r.name.startsWith(THREAD_ROUTER_SUBPROCESSOR));
  const effective = row ? subprocessorEffectiveDate(row) : null;
  return row !== undefined && (effective === null || today >= effective);
}

/** The router has a key it can use. A value dotenvx could not decrypt is no key. */
export function threadRouterConfigured(): boolean {
  const key = config.TYPESAFE_API_KEY;
  if (!key || key.startsWith('encrypted:')) return false;
  return threadRouterNoticeServed(config.INTERNAL_KORTIX_ENV, new Date().toISOString().slice(0, 10));
}

/** One quoted line of a thread, for the model. Pure. */
function routerLine(row: { author: string; source: string; text: string }): string {
  const who = row.source === 'notice' ? 'Notice' : row.author === 'person' ? 'Person' : 'Agent';
  return `${who}: ${row.author === 'person' ? row.text : genuiToMarkdown(row.text)}`;
}

/**
 * The threads a plain message may join: the chat's newest threads up to
 * `seq`, newest first. A candidate has a worker (a `thread` run): a message
 * filed in a thread without one would start a session, the opposite of the
 * point. That worker runs or is done: a failed one is no place to continue.
 * Its root is a top-level message that is no notice and no task's post, and
 * its newest message is younger than {@link ROUTER_THREAD_AGE_MAX_MS}.
 */
export async function routerThreads(chatId: string, seq: number): Promise<RouterThread[]> {
  const found = await db.execute<{ root: string; idle_ms: string | number; title: string; status: string; root_text: string }>(sql`
    with recent as (
      select coalesce(m.thread_root_id, m.message_id) as root, m.seq, m.created_at
        from ${agentChatMessages} m
       where m.chat_id = ${chatId}::uuid and m.seq <= ${seq}
       order by m.seq desc limit ${ROUTER_SCAN}
    ), roots as (
      select root, max(seq) as last_seq, max(created_at) as last_at from recent group by root
    )
    select r.root::text as root, extract(epoch from now() - r.last_at) * 1000 as idle_ms,
           w.title, w.status, left(rm.text, ${ROUTER_TEXT_CHARS}) as root_text
      from roots r
      join ${agentChatMessages} rm
        on rm.message_id = r.root and rm.chat_id = ${chatId}::uuid
       and rm.thread_root_id is null and rm.task_id is null and rm.source <> 'notice'
      join lateral (
        select run.title, run.status from ${agentChatRuns} run
         where run.chat_id = ${chatId}::uuid and run.trigger = 'thread' and run.thread_root_id = r.root
         order by run.created_at desc limit 1
      ) w on true
     where w.status in ('running', 'done') and r.last_at > now() - make_interval(secs => ${ROUTER_THREAD_AGE_MAX_MS / 1000})
     order by r.last_seq desc
     limit ${ROUTER_THREADS_MAX}`);
  const threads = [...found];
  if (threads.length === 0) return [];
  const roots = sql.join(threads.map((thread) => sql`${thread.root}::uuid`), sql`, `);
  const lines = await db.execute<{ root: string; seq: string | number; author: string; source: string; text: string }>(sql`
    select t.root::text as root, m.seq, m.author, m.source, m.text
      from unnest(array[${roots}]) as t(root)
     cross join lateral (
       -- Two branches, each on its own index: one filter over both walks the chat back to its first message.
       select x.seq, x.author, x.source, left(x.text, ${ROUTER_TEXT_CHARS}) as text
         from (
           select r.seq, r.author, r.source, r.text from ${agentChatMessages} r
            where r.message_id = t.root and r.chat_id = ${chatId}::uuid and r.seq <= ${seq}
           union all
           (select y.seq, y.author, y.source, y.text from ${agentChatMessages} y
             where y.chat_id = ${chatId}::uuid and y.thread_root_id = t.root and y.seq <= ${seq}
             order by y.seq desc limit ${ROUTER_THREAD_MESSAGES})
         ) x
        order by x.seq desc limit ${ROUTER_THREAD_MESSAGES}
     ) m`);
  const byRoot = new Map<string, Array<{ seq: number; author: string; source: string; text: string }>>();
  for (const line of lines) {
    const list = byRoot.get(line.root) ?? [];
    list.push({ ...line, seq: Number(line.seq) });
    byRoot.set(line.root, list);
  }
  return threads.map((thread) => {
    const newest = (byRoot.get(thread.root) ?? []).sort((a, b) => a.seq - b.seq);
    const last = newest[newest.length - 1];
    const status: RouterThreadStatus = last?.source === 'notice' ? 'stopped' : thread.status === 'running' ? 'working' : 'done';
    return {
      root: thread.root,
      topic: genuiToMarkdown(thread.root_text).trim() || thread.title.trim() || '(files only)',
      status,
      idleMs: Number(thread.idle_ms),
      latest: newest.map(routerLine),
    };
  });
}

/** One call to the model. Null on a timeout, a refusal or an answer that does not hold. Never throws. */
async function routerAnswer(input: RouterInput, fields: Record<string, unknown>): Promise<RouterJudgment | null> {
  try {
    const response = await fetch(`${config.TYPESAFE_API_URL.replace(/\/+$/, '')}/v1/systemone`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.TYPESAFE_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(routerRequest(THREAD_ROUTER_MODEL, input)),
      signal: AbortSignal.timeout(THREAD_ROUTER_TIMEOUT_MS),
    });
    if (!response.ok) {
      // The body can quote the request, which is the person's text: the status only.
      await response.body?.cancel().catch(() => undefined);
      logger.warn('[agent-chat] thread router refused; the time rules decide', { ...fields, upstream_status: response.status });
      return null;
    }
    const judgment = routerJudgment(await response.json(), input.threads);
    if (!judgment) logger.warn('[agent-chat] thread router answer not usable; the time rules decide', fields);
    return judgment;
  } catch (error) {
    logger.warn('[agent-chat] thread router call failed; the time rules decide', { ...fields, error: error instanceof Error ? error.name : 'error' });
    return null;
  }
}

/**
 * Where the router sends a plain message of `chatId`, or null when it has no
 * say: no usable key, an account inside the EU data boundary (also when that
 * read fails), no candidate thread, or a call that failed. `seq` is the
 * chat's newest message the decision saw. Never throws.
 */
export async function routeThread(input: {
  accountId: string;
  chatId: string;
  seq: number;
  text: string;
  fileNames: string[];
}): Promise<RouterDecision | null> {
  if (!threadRouterConfigured()) return null;
  const fields = { chat_id: input.chatId };
  try {
    if ((await accountDataBoundary(input.accountId)) !== null) return null;
    const threads = await routerThreads(input.chatId, input.seq);
    if (threads.length === 0) return null;
    const started = Date.now();
    const judgment = await routerAnswer({ text: input.text, fileNames: input.fileNames, threads }, fields);
    if (!judgment) return null;
    // `threads` come newest first.
    const decision = routerDecision(judgment, threads[0]?.root);
    logger.info('[agent-chat] thread router decided', {
      ...fields,
      decision: decision.kind,
      threads: threads.length,
      continues: judgment.continues,
      light: judgment.light,
      pick: judgment.pick.p,
      ms: Date.now() - started,
    });
    return decision;
  } catch (error) {
    logger.warn('[agent-chat] thread router skipped; the time rules decide', { ...fields, error: loggedError(error) });
    return null;
  }
}
