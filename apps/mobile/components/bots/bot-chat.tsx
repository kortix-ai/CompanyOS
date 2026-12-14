/**
 * The glue between a Bot and the existing thread screen (ProjectScreen):
 *
 * - `BotChatOpener` reads the viewer's chat with a Bot (`useBotChat`, a POST
 *   that gets or creates it) and hands its session id to the session open
 *   path. Mounted once per tap (a `key`), so each tap asks the server again:
 *   a chat the server rotated to a new session opens that new session, never
 *   a cached old one (`isFetchedAfterMount`).
 * - `useMarkBotReadWhileVisible` marks the chat read while it is on screen
 *   and the app is in front (`useMarkBotRead`), once per reply.
 * - `BotThreadMark` is the Bot's pixel mark beside its name in the header.
 */

import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useBotChat, useMarkBotRead } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';

import { AgentPixelMark } from '@/components/session/tool/shared/agent-pixel-mark';
import { botMarkSlug, shouldMarkBotRead } from '@/lib/bots/bot-rows';

export function BotChatOpener({
  projectId,
  botId,
  onOpen,
  onError,
}: {
  projectId: string;
  botId: string;
  /** The chat's current session id, once this mount's read confirmed it. */
  onOpen: (sessionId: string) => void;
  onError: () => void;
}) {
  const chat = useBotChat(projectId, botId);
  const sessionId = chat.data?.session_id ?? null;
  const confirmed = chat.isFetchedAfterMount && !chat.isFetching;
  const failed = chat.isError && !chat.isFetching;
  const doneRef = useRef(false);
  useEffect(() => {
    if (doneRef.current) return;
    if (failed) {
      doneRef.current = true;
      onError();
    } else if (confirmed && sessionId) {
      doneRef.current = true;
      onOpen(sessionId);
    }
  }, [confirmed, failed, sessionId, onOpen, onError]);
  return null;
}

function useAppActive(): boolean {
  const [active, setActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => sub.remove();
  }, []);
  return active;
}

/** Marks the Bot's chat read while it shows (`visible`) and the app is in front. */
export function useMarkBotReadWhileVisible(projectId: string, bot: Bot | null, visible: boolean) {
  const { mutate } = useMarkBotRead(projectId);
  const appActive = useAppActive();
  const lastMarkedRef = useRef<string | null>(null);
  const botId = bot?.bot_id ?? null;
  const unread = bot?.unread === true;
  const markKey = `${botId}:${bot?.last_message?.at ?? ''}`;
  const shown = visible && appActive && !!botId;
  useEffect(() => {
    if (!botId) return;
    if (!shouldMarkBotRead({ visible: shown, unread, markKey, lastMarkedKey: lastMarkedRef.current })) return;
    lastMarkedRef.current = markKey;
    mutate(botId);
  }, [shown, unread, markKey, botId, mutate]);
}

export function BotThreadMark({ bot }: { bot: Pick<Bot, 'bot_id' | 'builtin'> }) {
  return <AgentPixelMark slug={botMarkSlug(bot)} />;
}
