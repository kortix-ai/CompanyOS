'use client';

import type { Bot } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { useEffect, useMemo, useState } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { cn } from '../../lib/utils';
import { prefersReducedMotion } from '../../lib/reduced-motion';
import { Bubble } from '../../primitives/bubble';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { bubbleCorners } from './bot-conversation-items';
import { MessageClock, WorkingLine } from './bot-conversation-rows';
import { BotMessageActions } from './bot-message-actions';
import { BotStarterCards } from './bot-starter-cards';
import { botTemplateOf } from './bot-templates';

/** The screen fades in once, as one piece (no stagger); reduced motion shows it at once. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** One message of the introduction arrives. */
const ARRIVE = 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1 duration-(--duration-normal) ease-out';
/** Bots whose empty chat already faded in on this page: a switch back shows it at once. */
const ENTERED = new Set<string>();

export interface BotConversationEmptyProps {
  bot: Bot;
  /** Nothing follows the hello yet: the starter cards show. */
  empty?: boolean;
  /** Send a message as the person. Absent: the viewer may not post, so there is nothing to start. */
  onStart?: (text: string) => void;
  /** The chat takes sends. */
  ready?: boolean;
}

/**
 * The top of a Bot's chat, before and after the first message. With
 * `kortix_v2_ux`, the agent introduces itself in messages of its own
 * (`Introduction`); without it, a short hello in three bubbles.
 */
export function BotConversationEmpty(props: BotConversationEmptyProps) {
  const v2 = useFeatureFlag(props.bot.project_id, 'kortix_v2_ux').enabled === true;
  return v2 ? <Introduction {...props} /> : <Hello bot={props.bot} />;
}

function Hello({ bot }: { bot: Bot }) {
  const t = useTranslations('botPage');
  const template = botTemplateOf(bot);
  const about = bot.description.trim() || template?.description?.trim() || '';
  const hello = [t('chat.intro.hello', { name: bot.name }), ...(about ? [about] : []), t('chat.intro.ask')];
  const [enter] = useState(() => !ENTERED.has(bot.bot_id));
  useEffect(() => {
    ENTERED.add(bot.bot_id);
  }, [bot.bot_id]);

  return (
    <div className={cn('flex flex-col items-start gap-0.5', enter && ENTER)}>
      {hello.map((line, index) => (
        <Bubble key={index} variant="secondary" className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, hello.length, 'start'))}>
          <p className={cn(MESSAGE_TEXT_CLASS, 'wrap-break-word whitespace-pre-wrap')}>{line}</p>
        </Bubble>
      ))}
    </div>
  );
}

/** The typing dots stand this long before each message of the introduction (ms). */
const BEAT_MS = 650;

/** Where this browser keeps when a chat's introduction first arrived: later visits show it at once, with that time. */
const greetedKey = (bot: Bot) => `kortix:agent-hello:${bot.project_id}:${bot.bot_id}`;

function readGreeted(bot: Bot): string | null {
  try {
    const at = window.localStorage.getItem(greetedKey(bot));
    return at && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

/**
 * The agent's first messages: its name and the time (left out where this
 * browser never saw the chat empty: nothing says when it was), then who it is,
 * what it does and a question, one bubble each. The first time a new chat
 * opens they are sent one by one, the typing dots before each; any click, key
 * or scroll shows the rest. Every bubble holds its place from the start, so
 * nothing moves. The starter card follows while the chat is empty.
 */
function Introduction({ bot, empty = false, onStart, ready = false }: BotConversationEmptyProps) {
  const lines = useIntroduction(bot);
  const [greeted] = useState(() => {
    const before = readGreeted(bot);
    return { at: before ?? (empty ? new Date().toISOString() : null), first: empty && !before };
  });
  useEffect(() => {
    if (!greeted.first || !greeted.at) return;
    try {
      window.localStorage.setItem(greetedKey(bot), greeted.at);
    } catch {
      // No storage: the introduction arrives again on the next visit.
    }
  }, [greeted, bot]);

  const arrival = useArrival(greeted.first, lines.length);
  // A message sent meanwhile ends it: the dots are then the reply's.
  const sent = empty ? arrival.sent : Infinity;
  const live = arrival.live;
  const arriving = sent < lines.length;

  return (
    <div className="flex flex-col gap-3">
      <div data-testid="agent-introduction" className="flex flex-col items-start gap-0.5">
        {/* The name starts on the bubbles' text edge (their `px-3.5`). */}
        <div className="text-muted-foreground flex max-w-full min-w-0 items-center gap-2 text-xs @4xl/botchat:pl-3.5">
          <BotMarkTile bot={bot} className="@4xl/botchat:hidden" />
          <span className="min-w-0 truncate">{bot.name}</span>
          {greeted.at ? <MessageClock at={greeted.at} className="shrink-0 tabular-nums" /> : null}
        </div>
        {lines.map((line, index) => (
          <div key={index} data-sent={index < sent} className="group/message relative flex w-full items-end gap-1">
            {/* A wide chat has a margin: the mark stands there, beside the newest message. */}
            {index === Math.min(sent, lines.length - 1) ? <BotMarkTile bot={bot} size={21} className="absolute right-full bottom-0 mr-2.5 hidden @4xl/botchat:inline-flex" /> : null}
            <Bubble
              variant="secondary"
              className={cn('mr-0 max-w-[80%] min-w-0', bubbleCorners(index, lines.length, 'start'), index >= sent && 'invisible', live && index < sent && ARRIVE)}
            >
              <p className={cn(MESSAGE_TEXT_CLASS, 'wrap-break-word whitespace-pre-wrap')}>{line}</p>
            </Bubble>
            {index < sent ? <BotMessageActions text={line} side="start" /> : null}
            {index === sent ? <WorkingLine quiet name={bot.name} className="absolute top-0 left-0" /> : null}
          </div>
        ))}
      </div>
      {empty && onStart ? (
        // The card keeps its place while the messages arrive, then fades in.
        <div inert={arriving} className={cn('transition-opacity duration-(--duration-moderate) ease-out motion-reduce:transition-none', arriving && 'opacity-0')}>
          <BotStarterCards bot={bot} disabled={!ready} onStart={onStart} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * How many of the introduction's messages are sent: all, or one more each beat
 * from mount until the person does anything. Never under reduced motion.
 * `live`: they arrived while the person watched.
 */
function useArrival(first: boolean, count: number): { sent: number; live: boolean } {
  const [live] = useState(() => first && !prefersReducedMotion());
  const [sent, setSent] = useState(() => (live ? 0 : Infinity));
  const arriving = sent < count;
  useEffect(() => {
    if (!arriving) return;
    const timer = setTimeout(() => setSent((now) => now + 1), BEAT_MS);
    return () => clearTimeout(timer);
  }, [arriving, sent]);
  useEffect(() => {
    if (!arriving) return;
    const end = () => setSent(Infinity);
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const input of inputs) window.addEventListener(input, end, { passive: true });
    return () => {
      for (const input of inputs) window.removeEventListener(input, end);
    };
  }, [arriving]);
  return { sent, live };
}

/**
 * The introduction, one message each: the name, what the agent is for (its
 * description, else its template's, else what it can do in this workspace) and
 * the question. Only abilities the loaded data confirms are named.
 */
function useIntroduction(bot: Bot): string[] {
  const t = useTranslations('botPage.chat.intro');
  const locale = useLocale();
  const goals = useFeatureFlag(bot.project_id, 'goals').enabled;
  const artifacts = useFeatureFlag(bot.project_id, 'artifacts').enabled;
  const browser = bot.capabilities?.includes('browser') === true;
  const about = bot.description.trim() || botTemplateOf(bot)?.description.trim() || '';
  return useMemo(() => {
    const can = [...(goals ? [t('canGoals')] : []), ...(artifacts ? [t('canDocuments')] : []), t('canApps'), t('canChecks'), ...(browser ? [t('canBrowse')] : [])];
    const list = new Intl.ListFormat(locale, { type: 'conjunction' }).format(can);
    return [t('hello', { name: bot.name }), about || t('can', { list }), t('ask')];
  }, [t, locale, goals, artifacts, browser, bot.name, about]);
}
