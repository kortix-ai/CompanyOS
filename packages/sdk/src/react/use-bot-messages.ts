'use client';

import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useSyncStore } from '../browser/stores/sync-store';
import { botChatRefreshMark } from '../core/bots/live-reply';
import { ApiError } from '../core/http/api-client';
import {
  listBotMessages,
  sendBotMessage,
  type BotChat,
  type BotMessage,
  type BotMessageSendInput,
  type BotMessagesResponse,
} from '../core/rest/projects-client/bots';
import { selectSessionLogThread, type SessionLogState } from '../core/session-log/store';
import { generateSessionId } from '../platform/session-id';
import { contract } from './query-contracts';
import { qk } from './query-keys';

// Takes `null` ids while the project's `kortix_bot` flag is off: nothing loads.
type Id = string | null | undefined;

/** Messages one DM page reads (the server's default page). */
const PAGE_SIZE = 50;
/** How often the DM re-reads while the chat or one of its tasks works (`live`). */
const LIVE_MS = 5_000;
/** A burst of log changes (a step that ends, a tool call that finishes) is one re-read, this long after the last. */
const SETTLE_MS = 300;
/** The turn-end post can land after the log says the turn ended: one more re-read this long after a change. */
const LATE_POST_MS = 2_500;

const inventory = contract('inventory');
/** A chat that does not exist (or a flag that is off) does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

/** The caller's DM with one Bot, as `useBotMessages` serves it. */
export interface BotMessagesView {
  /** Every message read so far, oldest first, each once. */
  messages: BotMessage[];
  /** Older messages exist: `loadOlder` reads the next page. */
  hasOlder: boolean;
  /** Read the next older page. One read at a time; a no-op when none is left. */
  loadOlder: () => Promise<void>;
  isLoadingOlder: boolean;
  /** The first page has not answered yet. False while the read is disabled. */
  isLoading: boolean;
  /** The read failed: an `ApiError` 404 `bot_not_found` when the flag is off or the caller has no chat with the Bot. */
  isError: boolean;
  error: unknown;
  /** Read every loaded page again (after a send: the prompt is stored when it is accepted). */
  refetch: () => Promise<void>;
}

/** Each session log's mark, computed once per log state: the store changes on every streamed word. */
const marks = new WeakMap<SessionLogState, string>();
function markOf(log: SessionLogState | undefined): string {
  if (!log) return '';
  let mark = marks.get(log);
  if (mark === undefined) {
    mark = botChatRefreshMark(selectSessionLogThread(log)?.messages ?? []);
    marks.set(log, mark);
  }
  return mark;
}

/** Each mark of `sessionIds`, joined: one string, so the store selector stays cheap and stable. */
function marksOf(logs: Record<string, SessionLogState | undefined>, sessionIds: readonly string[]): string {
  return sessionIds.map((id) => markOf(logs[id])).join('|');
}

/** The pages (newest first) as one list, oldest first, each message once. */
function oldestFirst(pages: readonly BotMessagesResponse[] | undefined): BotMessage[] {
  if (!pages) return [];
  const byId = new Map<string, BotMessage>();
  for (const page of [...pages].reverse()) for (const message of page.messages) byId.set(message.message_id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The caller's DM with a Bot (`GET …/bots/:botId/messages`): the person's
 * prompts and the Bot's posts, oldest first. The newest page loads first;
 * `loadOlder` reads the page before the oldest `seq`. `threadRootId`: only
 * that thread, its root message and every reply (`qk.project.botThreadMessages`).
 *
 * `sessionId`: the chat's current session. When its log in the sync store
 * says the DM may hold something new (a prompt landed, a tool call finished,
 * a step settled), the DM reads again, and once more a moment later for a
 * turn-end post that lands after the log says the turn ended. A streamed
 * word never re-reads it. `sessionIds`: the same for several sessions (the
 * chat's workers, `BotChat.workers`). `live`: the chat or one of its tasks works, so the
 * DM also re-reads every 5 s (a task's post never shows in the chat's log).
 * Pair it with `botLiveReply` to draw the reply the turn writes until its
 * post lands. A refusal (404, 403) is not retried.
 */
export function useBotMessages(
  projectId: Id,
  botId: Id,
  options?: { enabled?: boolean; sessionId?: string | null; sessionIds?: readonly string[]; live?: boolean; threadRootId?: string | null },
): BotMessagesView {
  const queryClient = useQueryClient();
  const enabled = options?.enabled !== false && !!projectId && !!botId;
  const live = options?.live === true;
  const threadRootId = options?.threadRootId || null;
  const queryKey = useMemo(
    () => (threadRootId ? qk.project.botThreadMessages(projectId ?? '', botId ?? '', threadRootId) : qk.project.botMessages(projectId ?? '', botId ?? '')),
    [projectId, botId, threadRootId],
  );
  const query = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }: { pageParam: number | undefined }) =>
      listBotMessages(projectId as string, botId as string, {
        ...(pageParam === undefined ? {} : { before: pageParam }),
        limit: PAGE_SIZE,
        ...(threadRootId ? { thread_root_id: threadRootId } : {}),
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last: BotMessagesResponse) => (last.has_more && last.messages.length > 0 ? last.messages[0]!.seq : undefined),
    enabled,
    ...inventory,
    retry: retryUnlessRefused,
    refetchInterval: (q) => (live ? LIVE_MS : (inventory.refetchInterval as (state: typeof q) => number | false)(q)),
  });

  const sessionId = options?.sessionId ?? null;
  const sessionIdsKey = (options?.sessionIds ?? []).join(',');
  const watched = useMemo(() => [...(sessionId ? [sessionId] : []), ...(sessionIdsKey ? sessionIdsKey.split(',') : [])], [sessionId, sessionIdsKey]);
  const mark = useSyncStore((state) => (watched.length > 0 ? marksOf(state.sessionLogs, watched) : ''));
  const seen = useRef(mark);
  useEffect(() => {
    if (!enabled || seen.current === mark) return;
    seen.current = mark;
    const refresh = () => void queryClient.invalidateQueries({ queryKey, exact: true });
    const soon = setTimeout(refresh, SETTLE_MS);
    const late = setTimeout(refresh, LATE_POST_MS);
    return () => {
      clearTimeout(soon);
      clearTimeout(late);
    };
  }, [mark, enabled, queryClient, queryKey]);

  const pages = query.data?.pages;
  const messages = useMemo(() => oldestFirst(pages), [pages]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage, refetch: refetchPages, isLoading, isError, error } = query;
  const loadOlder = useCallback(async () => {
    if (hasNextPage && !isFetchingNextPage) await fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const refetch = useCallback(async () => {
    await refetchPages();
  }, [refetchPages]);
  return useMemo(
    () => ({ messages, hasOlder: !!hasNextPage, loadOlder, isLoadingOlder: isFetchingNextPage, isLoading, isError, error, refetch }),
    [messages, hasNextPage, loadOlder, isFetchingNextPage, isLoading, isError, error, refetch],
  );
}

/** What a send takes. `message_id` is filled in by the hook on the first try. */
export interface BotMessageDraft extends Omit<BotMessageSendInput, 'message_id'> {
  /** Leave unset: the hook writes a new id here, so a retry with the same object repeats the same send (the server keeps one message). */
  message_id?: string;
}

type MessagePages = InfiniteData<BotMessagesResponse, number | undefined>;
/** The cached lists the optimistic insert wrote to, with what they held before. */
type Snapshot = (readonly [readonly unknown[], MessagePages])[];

/** Change one cached message list (the whole DM or one thread) when it is loaded. */
function editPages(queryClient: QueryClient, key: readonly unknown[], edit: (data: MessagePages) => MessagePages): MessagePages | undefined {
  const data = queryClient.getQueryData<MessagePages>(key);
  if (data && data.pages.length > 0) queryClient.setQueryData<MessagePages>(key, edit(data));
  return data;
}

/** The chat's id, from the cached chat or any cached message; `''` while neither is cached. */
function cachedChatId(queryClient: QueryClient, projectId: string, botId: string): string {
  const chat = queryClient.getQueryData<BotChat>(qk.project.botChat(projectId, botId));
  if (chat?.chat_id) return chat.chat_id;
  for (const [, data] of queryClient.getQueriesData<MessagePages>({ queryKey: qk.project.botMessages(projectId, botId) })) {
    const id = data?.pages.flatMap((page) => page.messages).find((message) => message.chat_id)?.chat_id;
    if (id) return id;
  }
  return '';
}

/**
 * Send a person's message to the caller's chat with a Bot (`sendBotMessage`).
 * Optimistic: the message joins the newest page of the whole DM, and of its
 * thread when `thread_root_id` names one, under its own `message_id`, with
 * the next `seq` and `user_id: null`; the stored message replaces it when
 * the server answers. A refusal takes only that message back out and rejects with the `ApiError` (429
 * `bot_thread_limit`, 409 `message_id_conflict`); the caller shows it. On
 * settle the DM, every thread of it, and the chat (`useBotChat`: its
 * `workers`) read again. Resolves the stored message.
 */
export function useSendBotMessage(projectId: string, botId: string) {
  const queryClient = useQueryClient();
  return useMutation<BotMessage, unknown, BotMessageDraft, Snapshot>({
    mutationFn: (draft) =>
      sendBotMessage(projectId, botId, {
        message_id: draft.message_id ?? (draft.message_id = generateSessionId()),
        text: draft.text,
        ...(draft.files?.length ? { files: draft.files.map((file) => ({ path: file.path })) } : {}),
        ...(draft.thread_root_id ? { thread_root_id: draft.thread_root_id } : {}),
      }),
    onMutate: async (draft) => {
      draft.message_id ??= generateSessionId();
      const messageId = draft.message_id;
      await queryClient.cancelQueries({ queryKey: qk.project.botMessages(projectId, botId) });
      const keys = [
        qk.project.botMessages(projectId, botId),
        ...(draft.thread_root_id ? [qk.project.botThreadMessages(projectId, botId, draft.thread_root_id)] : []),
      ];
      const chatId = cachedChatId(queryClient, projectId, botId);
      const snapshot: Snapshot = [];
      for (const key of keys) {
        const before = editPages(queryClient, key, (data) => {
          const all = data.pages.flatMap((page) => page.messages);
          if (all.some((message) => message.message_id === messageId)) return data;
          const row: BotMessage = {
            message_id: messageId,
            chat_id: chatId,
            seq: all.reduce((max, message) => Math.max(max, message.seq), 0) + 1,
            author: 'person',
            user_id: null,
            session_id: null,
            run_id: null,
            task_id: null,
            thread_root_id: draft.thread_root_id ?? null,
            text: draft.text,
            files: (draft.files ?? []).map((file) => ({ path: file.path, kind: 'file' })),
            source: 'person',
            created_at: new Date().toISOString(),
          };
          const [newest, ...older] = data.pages;
          return { ...data, pages: [{ ...newest!, messages: [...newest!.messages, row] }, ...older] };
        });
        if (before) snapshot.push([key, before]);
      }
      return snapshot;
    },
    onSuccess: (message, _draft, snapshot) => {
      for (const [key] of snapshot ?? []) {
        editPages(queryClient, key, (data) => ({
          ...data,
          pages: data.pages.map((page) => ({ ...page, messages: page.messages.map((m) => (m.message_id === message.message_id ? message : m)) })),
        }));
      }
    },
    // Only this message comes back out: another send in flight keeps its own row.
    onError: (_error, draft, snapshot) => {
      for (const [key] of snapshot ?? []) {
        editPages(queryClient, key, (data) => ({
          ...data,
          pages: data.pages.map((page) => ({ ...page, messages: page.messages.filter((m) => m.message_id !== draft.message_id) })),
        }));
      }
    },
    onSettled: (): void => {
      void queryClient.invalidateQueries({ queryKey: qk.project.botMessages(projectId, botId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.botChat(projectId, botId) });
    },
  });
}
