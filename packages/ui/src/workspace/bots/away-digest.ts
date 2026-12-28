'use client';

import type { BotMessage, BotRun } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { dmKey } from './bot-conversation-dm';

/** Away this long, the chat says what happened in the meantime (ms). */
export const AWAY_MS = 2 * 3_600_000;
const storageKey = (botId: string) => `kortix:agent-chat-left:v1:${botId}`;

/** What ended after `left`: the first answer since, and how many tasks the Agent finished. Pure. */
export function awaySince(messages: readonly BotMessage[], runs: readonly BotRun[], left: number): { messageId: string; done: number } | null {
  const first = messages.find((message) => message.author === 'agent' && message.source !== 'notice' && Date.parse(message.created_at) > left);
  if (!first) return null;
  const done = runs.filter((run) => run.trigger === 'child' && run.status === 'done' && run.finished_at !== null && Date.parse(run.finished_at) > left).length;
  return { messageId: first.message_id, done };
}

/**
 * After a few hours away: where the new answers start (`sinceKey`), and one
 * sentence about them ("While you were away: 3 tasks done, 1 needs you"). This
 * browser remembers when the reader left the chat.
 */
export function useAwayDigest({
  botId,
  messages,
  runs,
  loaded,
  waiting,
}: {
  botId: string;
  messages: readonly BotMessage[];
  runs: readonly BotRun[];
  loaded: boolean;
  /** How many things wait on the person now. */
  waiting: number;
}): { sinceKey: string | null; digest: string | null } {
  const t = useTranslations('botPage.chat.away');
  // When the reader left, once they come back after `AWAY_MS`.
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    const key = storageKey(botId);
    const back = () => {
      try {
        const at = Number(localStorage.getItem(key));
        if (at > 0 && Date.now() - at > AWAY_MS) setLeft(at);
      } catch {
        // Storage blocked: the chat opens as it always did.
      }
    };
    const leave = () => {
      try {
        localStorage.setItem(key, String(Date.now()));
      } catch {
        // As above.
      }
    };
    const onVisibility = () => (document.hidden ? leave() : back());
    if (!document.hidden) back();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', leave);
    return () => {
      leave();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', leave);
    };
  }, [botId]);
  const since = loaded && left !== null ? awaySince(messages, runs, left) : null;
  if (!since) return { sinceKey: null, digest: null };
  const parts = [...(since.done > 0 ? [t('done', { count: since.done })] : []), ...(waiting > 0 ? [t('needsYou', { count: waiting })] : [])];
  return { sinceKey: dmKey(since.messageId), digest: parts.length > 0 ? t('line', { summary: parts.join(', ') }) : null };
}
