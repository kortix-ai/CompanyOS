'use client';

import type { Bot, ToolCallBlock } from '@kortix/sdk';
import { useAddBotMemoryNote, useSessionLogThread, useUnarchiveBot, type UseSessionResult } from '@kortix/sdk/react';
import { CaretDownIcon, XCircleIcon } from '@phosphor-icons/react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { ProjectScope } from '../../internal/project-scope';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { STATUS_TEXT } from '../../primitives/status';
import { errorToast, successToast } from '../../primitives/toast';
import { SessionPanelFallback } from '../../session/panel/panel-fallback';
import { ShowGroupRenderer } from '../../session/tool/show-group-renderer';
import { ToolPartRenderer } from '../../session/tool/tool-part-renderer';
import '../../session/tool/tools/register';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { ThrottledMarkdown } from '../../session/turn/throttled-markdown';
import { markdownToPlainText } from '../spaces/space-timeline';
import { Dotm3x3_19 } from '../../primitives/dot-matrix/dotm-3x3-19';
import { SessionBusyIndicator } from '../../session/status/session-busy-indicator';
import { BotComposer, focusBotComposer, type BotOutgoing, type BotReplyTarget } from './bot-composer';
import {
  bubbleCorners,
  conversationItems,
  conversationRows,
  lastPersonText,
  messageTime,
  parseReply,
  replyExcerpt,
  type ConversationItem,
  type ConversationRow,
} from './bot-conversation-items';
import { BotConversationEmpty } from './bot-conversation-empty';
import { BotMessageActions, BotRememberContext } from './bot-message-actions';

/**
 * The conversation column: the width of the session transcript. The stream
 * and the composer share it, so their edges are one x. The gutter follows
 * the chat's own width (`@container/botchat`), not the window: the column
 * narrows when the right panel opens.
 */
const COLUMN = 'mx-auto w-full max-w-3xl min-w-0 px-4 @xl/botchat:px-7';
/** How close to the end counts as "at the end" (px): a pixel of drift does not stop the follow. */
const END_SLACK_PX = 64;
/** The paced read of the live thread, as the session transcript paces it. */
const THREAD_THROTTLE_MS = 50;
/** How long the "New" line stays once it is on screen with the tab visible (ms). */
const UNREAD_CLEAR_MS = 2000;
/** A reply's markdown: body type, and headings at the body rung, never a page heading inside chat. */
const REPLY_CLASS = cn(
  MESSAGE_TEXT_CLASS,
  'min-w-0 [&_.kortix-markdown]:text-sm',
  '[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm',
  '[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium [&_h5]:font-medium [&_h6]:font-medium',
);
/** A message that arrived while the chat was on screen fades in; history and reduced motion do not. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** A bubble's width: four fifths of the column, so the hover actions always fit beside it. */
const BUBBLE_WIDTH = 'max-w-[80%] min-w-0';
/** Every chat bubble is fully round, both sides: no squared corner toward the speaker. Cards keep their own radius. */

/**
 * The Bot chat as a plain conversation: the person's messages in bubbles on
 * the right, the Bot's replies in bubbles on the left, the files it shows as
 * cards on the left, and a centred time line between quiet runs. No name and
 * no mark. The session behind it keeps every tool call and step; "View work"
 * in a reply's More menu opens it.
 */
export function BotConversation({ bot, session }: { bot: Bot; session: UseSessionResult }) {
  const { projectId, sessionId, runtimeSessionId } = session;
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      <div className="@container/botchat relative flex min-h-0 flex-1 flex-col">
        <ConversationBody bot={bot} session={session} />
        {/* Renders nothing once the bot view's side panel is mounted; it covers the window before the runtime is up. */}
        <SessionPanelFallback projectId={projectId} projectSessionId={sessionId} runtimeSessionId={runtimeSessionId} />
      </div>
    </ProjectScope>
  );
}

function ConversationBody({ bot, session }: { bot: Bot; session: UseSessionResult }) {
  const t = useTranslations('botPage');
  const thread = useSessionLogThread(session, undefined, {
    throttleMs: THREAD_THROTTLE_MS,
  });
  const items = useMemo(() => conversationItems(thread?.messages ?? []), [thread]);
  const workHref = uiRoutes().session(session.projectId, session.sessionId);
  const ready = session.switched && !!session.runtimeSessionId;
  const canChat = !bot.archived_at && bot.access.use;

  // "Remember this" on a reply: shared memory for people who configure the Bot, their own otherwise.
  const addNote = useAddBotMemoryNote(session.projectId, bot);
  const remember = useCallback(
    (text: string) =>
      addNote.mutate(
        {
          scope: bot.access.configure ? 'bot' : 'mine',
          text,
          source_session_id: session.sessionId,
        },
        {
          onSuccess: () => successToast(t('chat.remembered')),
          onError: () => errorToast(t('chat.rememberFailed')),
        },
      ),
    [addNote, bot.access.configure, session.sessionId, t],
  );

  // A message sent before the bot's computer is up waits here, drawn as sent, and goes out once it is.
  const [waiting, setWaiting] = useState<{ text: string; at: string }[]>([]);
  const { send } = session;
  useEffect(() => {
    if (!ready || waiting.length === 0) return;
    for (const item of waiting) send(item.text);
    setWaiting([]);
  }, [ready, waiting, send]);

  // A message with files, drawn as sent while its uploads finish (see `fromComposer`).
  const personCount = useMemo(() => items.filter((item) => item.kind === 'person').length, [items]);
  const [outgoing, setOutgoing] = useState<{ key: string; text: string; at: string; after: number }[]>([]);

  // The last message sent, so a send that failed keeps its bubble and offers Retry.
  const [lastSent, setLastSent] = useState<{ text: string; at: string } | null>(null);
  const unsent = session.sendError && lastSent ? lastSent : null;

  const shown = useMemo<ConversationItem[]>(() => {
    const out: ConversationItem[] = [
      ...items,
      ...waiting.map((item, i) => ({
        kind: 'person' as const,
        key: `waiting:${i}`,
        ...item,
      })),
    ];
    // Until its echo is in the log: one bubble, never two.
    for (const item of outgoing)
      if (item.text && personCount <= item.after)
        out.push({
          kind: 'person',
          key: item.key,
          text: item.text,
          at: item.at,
        });
    if (unsent && lastPersonText(out) !== unsent.text) out.push({ kind: 'person', key: 'unsent', ...unsent });
    return out;
  }, [items, waiting, outgoing, personCount, unsent]);
  const working = session.isBusy || waiting.length > 0 || outgoing.some((item) => personCount <= item.after);

  const { scrollRef, contentRef, onScroll, unseen, far, atEnd, follow, jump, keepPlace } = useConversationScroll(shown, working);
  const enter = useEnteringKeys(shown, thread !== null);
  const unread = useUnreadMarker(shown, thread !== null, atEnd);

  const submit = useCallback(
    (text: string) => {
      follow();
      const at = new Date().toISOString();
      setLastSent({ text, at });
      if (ready) send(text);
      else setWaiting((queue) => [...queue, { text, at }]);
    },
    [ready, send, follow],
  );

  // A message with files: drawn as sent at once, posted once its uploads are done. The
  // bubble stays until the session log has a newer person message (its echo), and goes
  // when the post fails, which gives the draft back to the composer.
  const fromComposer = useCallback(
    async ({ text, deliver }: BotOutgoing) => {
      if (!deliver) {
        if (text) submit(text);
        return;
      }
      follow();
      const at = new Date().toISOString();
      const key = `outgoing:${at}`;
      // Echoed ones are already hidden (`shown`); drop them here rather than in an effect.
      setOutgoing((list) => [...list.filter((item) => personCount <= item.after), { key, text, at, after: personCount }]);
      try {
        await deliver();
      } catch (error) {
        setOutgoing((list) => list.filter((item) => item.key !== key));
        throw error;
      }
    },
    [submit, follow, personCount],
  );

  // The message the next send replies to: Reply on a bubble sets it, the composer clears it.
  const [replyTo, setReplyTo] = useState<BotReplyTarget | null>(null);
  const startReply = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'person' && item.kind !== 'bot') return;
      const own = item.kind === 'bot' ? markdownToPlainText(item.text) : parseReply(item.text).text;
      const quote = replyExcerpt(own);
      if (!quote) return;
      setReplyTo({
        key: item.key,
        author: item.kind === 'bot' ? bot.name : null,
        quote,
      });
      focusBotComposer();
    },
    [bot.name],
  );

  // An example the person picked from the empty chat: it fills the composer, it does not send.
  const [draft, setDraft] = useState<{ id: number; text: string } | null>(null);
  const pick = useCallback((text: string) => setDraft((prev) => ({ id: (prev?.id ?? 0) + 1, text })), []);

  const loading = shown.length === 0 && !thread && !session.conversationEmpty && !session.isError;
  if (loading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  }
  if (shown.length === 0 && session.isError) {
    return (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.startFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" size="sm" onClick={session.retry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  const rows = conversationRows(shown);
  const lastItem = shown[shown.length - 1];
  // Three dots in the Bot's lane while it works and no reply streams in.
  const typing = working && !(lastItem?.kind === 'bot' && lastItem.streaming);
  const lastRow = rows[rows.length - 1];
  const typingAlone = typing && !(lastRow?.type === 'group' && lastRow.side === 'bot');
  const retry = (() => {
    const text = lastPersonText(shown);
    return canChat && !working && text ? () => submit(text) : undefined;
  })();
  const groupProps = {
    enter,
    workHref,
    runtimeSessionId: session.runtimeSessionId ?? undefined,
    sessionId: session.sessionId,
    onReply: canChat ? startReply : undefined,
  };

  // The composer floats over the bottom of the conversation: no band behind it, the
  // messages scroll under it, and the column's bottom padding keeps the last one clear.
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <BotRememberContext.Provider value={canChat ? remember : null}>
        <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
          {shown.length === 0 && !working ? (
            <BotConversationEmpty bot={bot} onPick={canChat ? pick : undefined} />
          ) : (
            <div ref={contentRef} className={cn(COLUMN, 'flex flex-col gap-4 pt-6 pb-40')}>
              {session.hasOlder ? <EarlierButton session={session} keepPlace={keepPlace} /> : null}
              {rows.map((row, index) => (
                <Fragment key={row.key}>
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                  <RowView
                    row={row}
                    {...groupProps}
                    typing={typing && index === rows.length - 1}
                    retry={retry}
                    resend={canChat ? submit : undefined}
                    unsent={unsent && row.type === 'group' && row.side === 'person' && index === rows.length - 1 ? unsent.text : null}
                    unread={unread}
                  />
                </Fragment>
              ))}
              {typingAlone ? <BotGroup {...groupProps} items={[]} typing retry={undefined} unread={unread} /> : null}
            </div>
          )}
        </div>
      </BotRememberContext.Provider>
      <div className="absolute inset-x-0 bottom-0">
        {/* The fade: the page colour at the bottom, clear a little above the composer, so
            messages dissolve as they scroll under it. Never takes a click. */}
        <div
          aria-hidden
          className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent"
        />
        <div className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} onClick={jump} />
          {canChat ? (
            <BotComposer
              session={session}
              placeholder={t('chat.placeholder', { name: bot.name })}
              onSend={fromComposer}
              prefill={draft}
              replyTo={replyTo}
              onReplyChange={setReplyTo}
              messages={thread?.messages.length ? thread.messages : undefined}
              onStop={session.isBusy && session.canStop ? () => void session.cancel() : undefined}
            />
          ) : (
            <ClosedComposer projectId={session.projectId} bot={bot} />
          )}
        </div>
      </div>
    </div>
  );
}

/** The composer slot of a chat the viewer cannot write to: archived, or no longer theirs to use. */
function ClosedComposer({ projectId, bot }: { projectId: string; bot: Bot }) {
  const t = useTranslations('botPage');
  const unarchive = useUnarchiveBot(projectId);
  const archived = !!bot.archived_at;
  return (
    <div className="bg-background text-muted-foreground flex min-h-11 items-center justify-center gap-3 rounded-xl border px-3.5 text-sm">
      <span className="text-pretty">{archived ? t('chat.archivedLine') : t('chat.noAccessLine')}</span>
      {archived && bot.access.configure ? (
        <Button
          variant="link"
          size="sm"
          className="h-auto px-0"
          disabled={unarchive.isPending}
          aria-busy={unarchive.isPending || undefined}
          onClick={() =>
            unarchive.mutate(bot.bot_id, {
              onError: () => errorToast(t('chat.unarchiveFailed')),
            })
          }
        >
          {t('chat.unarchive')}
        </Button>
      ) : null}
    </div>
  );
}

/** "New messages" after one arrived while the reader was away from the end; "Jump to latest" a screen or more up. */
function ScrollButton({ unseen, far, onClick }: { unseen: boolean; far: boolean; onClick: () => void }) {
  const t = useTranslations('botPage');
  if (!unseen && !far) return null;
  return (
    // 12px above the composer card, whatever its height: the button hangs off the composer slot's top edge.
    <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-3">
      {/* The session page's scroll button: an icon-only round outline button. */}
      <Button
        variant="outline"
        size="icon-md"
        aria-label={unseen ? t('chat.newMessages') : t('chat.jumpToLatest')}
        className="hit-area-2 bg-background hover:bg-muted pointer-events-auto rounded-full active:scale-[0.96] motion-reduce:scale-100"
        onClick={onClick}
      >
        <CaretDownIcon className="size-4" />
      </Button>
    </div>
  );
}

type UnreadMarker = ReturnType<typeof useUnreadMarker>;

interface GroupProps {
  enter: ReadonlySet<string>;
  workHref: string;
  runtimeSessionId?: string;
  /** The chat's session: its dot matrix is the working indicator, as on the session page. */
  sessionId: string;
  /** The Bot works and no reply streams in yet: this group ends in the session's working indicator. */
  typing: boolean;
  /** Resend the person's last message (a reply that failed). */
  retry?: () => void;
  unread: UnreadMarker;
  /** Reply to a message (absent when the viewer cannot write). */
  onReply?: (item: ConversationItem) => void;
}

function RowView({
  row,
  unsent,
  resend,
  ...props
}: GroupProps & {
  row: ConversationRow;
  unsent: string | null;
  resend?: (text: string) => void;
}) {
  if (row.type === 'time') return <TimeLine at={row.at} />;
  if (row.side === 'person') {
    return (
      <PersonGroup items={row.items} enter={props.enter} unsent={unsent} unread={props.unread} resend={resend} onReply={props.onReply} />
    );
  }
  return <BotGroup {...props} items={row.items} />;
}

/** Splice the "New" line in before the first unread item of a group (a group's first item gets it above the group). */
function withUnread(item: ConversationItem, index: number, unread: UnreadMarker, node: ReactNode) {
  if (index === 0 || item.key !== unread.key) return node;
  return (
    <Fragment key={item.key}>
      <UnreadLine lineRef={unread.lineRef} />
      {node}
    </Fragment>
  );
}

/**
 * One run of the Bot's messages: bubbles and cards on the column's left edge,
 * stacked tight. While the Bot works and nothing streams in yet, the run ends
 * in a bubble with the typing dots.
 */
function BotGroup({
  sessionId,
  items,
  enter,
  workHref,
  runtimeSessionId,
  typing,
  retry,
  unread,
  onReply,
}: GroupProps & { items: ConversationItem[] }) {
  const t = useTranslations('botPage');
  const last = items[items.length - 1];
  return (
    <div className="flex flex-col items-start gap-1">
      {items.map((item, index) =>
        withUnread(
          item,
          index,
          unread,
          <BotItem
            key={item.key}
            item={item}
            shape={bubbleCorners(index, items.length)}
            entering={enter.has(item.key)}
            workHref={workHref}
            runtimeSessionId={runtimeSessionId}
            retry={item === last ? retry : undefined}
            onReply={onReply}
          />,
        ),
      )}
      {typing ? (
        // The Bot is working: the glyph on the bubbles' left edge, then the session page's
        // shimmering status ("Thinking", then the rotating working labels).
        <SessionBusyIndicator ambient sessionId={sessionId} glyph={<Dotm3x3_19 size={20} className="shrink-0" />} className="h-9 px-1" />
      ) : null}
    </div>
  );
}

function BotItem({
  item,
  shape,
  entering,
  workHref,
  runtimeSessionId,
  retry,
  onReply,
}: {
  item: ConversationItem;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  workHref: string;
  runtimeSessionId?: string;
  retry?: () => void;
  onReply?: (item: ConversationItem) => void;
}) {
  const t = useTranslations('botPage');
  if (item.kind === 'result') {
    return (
      <div className={cn('w-full', BUBBLE_WIDTH, entering && ENTER)}>
        <ResultCards calls={item.calls} runtimeSessionId={runtimeSessionId} />
      </div>
    );
  }
  if (item.kind === 'failed') {
    return <FailedLine className={cn(entering && ENTER)} label={t('chat.replyFailed')} retry={retry} />;
  }
  if (item.kind !== 'bot') return null;
  return (
    <div className={cn('group/message flex w-full items-center gap-1', entering && ENTER)}>
      <Bubble variant="secondary" align="start" className={cn('mr-0', shape, BUBBLE_WIDTH)}>
        <div className={REPLY_CLASS}>
          <ThrottledMarkdown content={item.text} isStreaming={item.streaming} revealKey={item.streaming ? item.key : undefined} />
        </div>
      </Bubble>
      {item.streaming ? null : (
        <BotMessageActions
          text={item.text}
          reply
          workHref={workHref}
          onReply={onReply ? () => onReply(item) : undefined}
          time={<FullTime at={item.at} />}
        />
      )}
    </div>
  );
}

/**
 * One run of the person's messages: filled bubbles on the column's right
 * edge, stacked tight, Reply and Copy on each bubble's left on hover. A
 * reply opens with the message it answers as a quote strip; Copy copies the
 * person's own text only. A message that did not send says so under its
 * bubble, with Retry.
 */
function PersonGroup({
  items,
  enter,
  unsent,
  unread,
  resend,
  onReply,
}: {
  items: ConversationItem[];
  enter: ReadonlySet<string>;
  unsent: string | null;
  unread: UnreadMarker;
  /** Send a message again (one that did not send). */
  resend?: (text: string) => void;
  onReply?: (item: ConversationItem) => void;
}) {
  const t = useTranslations('botPage');
  const last = items[items.length - 1];
  const people = items.filter((item) => item.kind === 'person');
  return (
    <div className="flex flex-col items-end gap-1">
      {items.map((item, index) =>
        item.kind === 'person'
          ? withUnread(
              item,
              index,
              unread,
              <PersonItem
                key={item.key}
                item={item}
                shape={bubbleCorners(people.indexOf(item), people.length)}
                entering={enter.has(item.key)}
                onReply={onReply}
              />,
            )
          : null,
      )}
      {last && unsent && unsent === (last.kind === 'person' ? last.text : null) ? (
        <FailedLine label={t('chat.notSent')} retry={resend ? () => resend(unsent) : undefined} />
      ) : null}
    </div>
  );
}

/** One message of the person: the quote strip when it is a reply, then their own text. */
function PersonItem({
  item,
  shape,
  entering,
  onReply,
}: {
  item: Extract<ConversationItem, { kind: 'person' }>;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  onReply?: (item: ConversationItem) => void;
}) {
  const { quote, text } = parseReply(item.text);
  return (
    <div className={cn('group/message flex w-full items-center justify-end gap-1', entering && ENTER)}>
      <BotMessageActions text={text} onReply={onReply ? () => onReply(item) : undefined} time={<FullTime at={item.at} />} />
      {quote ? (
        // A reply: a tight inset holds the quote, one line in a page-coloured block, then the
        // person's words on the quote text's left edge.
        <Bubble align="end" className={cn('ml-0 flex flex-col gap-0.5 p-1 pb-1.5', shape, BUBBLE_WIDTH)}>
          <blockquote
            className={cn(
              'bg-background min-w-0 rounded-b-sm px-2 py-1',
              // Concentric with the bubble: its top radius minus the p-1 inset (xl 14px → lg 10px,
              // a run's 6px join → xs 2px).
              shape.includes('rounded-t-sm') || shape === 'rounded-sm' ? 'rounded-t-xs' : 'rounded-t-lg',
            )}
          >
            <p className="text-muted-foreground truncate text-xs leading-5">{quote.replace(/\s+/g, ' ')}</p>
          </blockquote>
          {text ? <BubbleContent className={cn(MESSAGE_TEXT_CLASS, 'px-2 pt-0.5')}>{text}</BubbleContent> : null}
        </Bubble>
      ) : (
        <Bubble align="end" className={cn('ml-0', shape, BUBBLE_WIDTH)}>
          {text ? <BubbleContent className={MESSAGE_TEXT_CLASS}>{text}</BubbleContent> : null}
        </Bubble>
      )}
    </div>
  );
}

/** A small muted line under a bubble that did not go through, with Retry. */
function FailedLine({ label, retry, className }: { label: string; retry?: () => void; className?: string }) {
  const t = useTranslations('botPage');
  return (
    <p className={cn('text-muted-foreground flex items-center gap-1.5 text-xs', className)}>
      <XCircleIcon className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      {label}
      {retry ? (
        <Button variant="link" size="sm" className="text-foreground h-auto px-0 text-xs" onClick={retry}>
          {t('chat.retry')}
        </Button>
      ) : null}
    </p>
  );
}

/** The files, pages and links the Bot showed, as the session draws them: a card, or one carousel for several. */
function ResultCards({ calls, runtimeSessionId }: { calls: ToolCallBlock[]; runtimeSessionId?: string }) {
  if (calls.length === 1) return <ToolPartRenderer call={calls[0]!} sessionId={runtimeSessionId} />;
  return <ShowGroupRenderer calls={calls} sessionId={runtimeSessionId} />;
}

function FullTime({ at }: { at: string }) {
  const locale = useLocale();
  return (
    <>
      {new Intl.DateTimeFormat(locale, {
        dateStyle: 'full',
        timeStyle: 'short',
      }).format(new Date(messageTime(at)))}
    </>
  );
}

/** The centred time over a run that starts the chat, a new day, or follows a quiet gap: "Today 2:09 AM", "Nov 28 12:47 PM". */
function TimeLine({ at }: { at: string }) {
  const t = useTranslations('botPage');
  const locale = useLocale();
  const iso = messageTime(at);
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const time = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  const label =
    date.toDateString() === today.toDateString()
      ? t('chat.today', { time })
      : date.toDateString() === yesterday.toDateString()
        ? t('chat.yesterday', { time })
        : `${new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
          }).format(date)} ${time}`;
  return (
    <p className="text-muted-foreground text-center text-xs tabular-nums">
      <time dateTime={iso}>{label}</time>
    </p>
  );
}

/** The line above messages that arrived while the reader was away. Blue means unread, as on agent rows. */
function UnreadLine({ lineRef }: { lineRef: (node: HTMLDivElement | null) => void }) {
  const t = useTranslations('botPage');
  return (
    <div ref={lineRef} role="separator" aria-label={t('chat.unread')} className="flex items-center gap-2">
      {/* The hairline carries the unread hue; the word stays meta ink (an accent paints a line or glyph, never text). */}
      <span aria-hidden className="border-kortix-blue flex-1 border-t" />
      <span aria-hidden className="text-muted-foreground text-xs">
        {t('chat.unread')}
      </span>
    </div>
  );
}

function EarlierButton({ session, keepPlace }: { session: UseSessionResult; keepPlace: ConversationScroll['keepPlace'] }) {
  const t = useTranslations('botPage');
  return (
    <div className="flex justify-center">
      <Button
        variant="ghost"
        size="sm"
        className="text-muted-foreground"
        disabled={session.isLoadingOlder}
        aria-busy={session.isLoadingOlder || undefined}
        onClick={() => void keepPlace(session.loadOlder)}
      >
        {t('chat.earlier')}
      </Button>
    </div>
  );
}

interface ConversationScroll {
  scrollRef: (node: HTMLDivElement | null) => void;
  contentRef: (node: HTMLDivElement | null) => void;
  onScroll: () => void;
  /** A message arrived after the reader left the end. */
  unseen: boolean;
  /** The reader is more than one screen above the end. */
  far: boolean;
  /** The reader is at the end (a ref: read it in effects, not in render). */
  atEnd: { readonly current: boolean };
  /** Stick to the end again (the person just sent). */
  follow: () => void;
  jump: () => void;
  /** Run a load that adds messages above, and keep the ones on screen where they are. */
  keepPlace: (load: () => Promise<void>) => Promise<void>;
}

/**
 * Follow the newest message while the reader is at the end. Scrolled up, the
 * list stays put and "New messages" offers the way back once a message
 * arrives after the reader left the end.
 */
function useConversationScroll(items: ConversationItem[], working: boolean): ConversationScroll {
  const scroller = useRef<HTMLDivElement | null>(null);
  const atEnd = useRef(true);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const lastKey = items[items.length - 1]?.key ?? null;
  const lastKeyRef = useRef(lastKey);
  useEffect(() => {
    lastKeyRef.current = lastKey;
  }, [lastKey]);
  // The newest message when the reader left the end; undefined while at the end.
  const [leftAt, setLeftAt] = useState<string | null | undefined>(undefined);
  const [far, setFar] = useState(false);

  const toEnd = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth && !reduce ? 'smooth' : 'auto',
    });
  }, []);

  // Content that grows (a streamed word, a card's image) keeps the end in view.
  useEffect(() => {
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (atEnd.current) toEnd();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [content, toEnd]);

  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
  }, [lastKey, working, toEnd]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const end = distance < END_SLACK_PX;
    atEnd.current = end;
    setFar(distance > el.clientHeight);
    setLeftAt((prev) => (end ? undefined : prev === undefined ? lastKeyRef.current : prev));
  }, []);

  const follow = useCallback(() => {
    atEnd.current = true;
    setLeftAt(undefined);
    setFar(false);
  }, []);
  const jump = useCallback(() => {
    follow();
    toEnd(true);
  }, [follow, toEnd]);
  const keepPlace = useCallback(async (load: () => Promise<void>) => {
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    await load();
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - before;
    });
  }, []);
  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
  }, []);

  const unseen = leftAt !== undefined && lastKey !== leftAt;
  return {
    scrollRef,
    contentRef: setContent,
    onScroll,
    unseen,
    far,
    atEnd,
    follow,
    jump,
    keepPlace,
  };
}

/**
 * The first message of the Bot that arrived while the reader was away (the
 * tab hidden, or scrolled up from the end). The "New" line sits above it and
 * clears 2 s after it is on screen with the tab visible. Client only: a
 * reload forgets it.
 */
function useUnreadMarker(items: ConversationItem[], loaded: boolean, atEnd: { readonly current: boolean }) {
  const [key, setKey] = useState<string | null>(null);
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    if (known.current === null) {
      known.current = new Set(items.map((item) => item.key));
      return;
    }
    const seen = known.current;
    // Only items after the last known one are new; a page loaded above is history.
    let lastKnown = -1;
    items.forEach((item, index) => {
      if (seen.has(item.key)) lastKnown = index;
    });
    const fresh = items.slice(lastKnown + 1);
    for (const item of items) seen.add(item.key);
    const first = fresh.find((item) => item.kind !== 'person');
    if (!first || (!document.hidden && atEnd.current)) return;
    setKey((prev) => prev ?? first.key);
  }, [items, loaded, atEnd]);

  const [line, setLine] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!key || !line) return;
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      if (visible && !document.hidden) timer = setTimeout(() => setKey(null), UNREAD_CLEAR_MS);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      check();
    });
    observer.observe(line);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [key, line]);
  return { key, lineRef: setLine };
}

/**
 * The keys of messages that arrived while the chat was on screen, so only
 * they animate in. The history the page opened on, and older pages loaded
 * above it, appear at once. A key that entered keeps its class: the
 * animation runs once, on mount.
 */
function useEnteringKeys(items: ConversationItem[], loaded: boolean): ReadonlySet<string> {
  const signature = loaded ? items.map((item) => item.key).join('\n') : null;
  const [state, setState] = useState<{
    signature: string | null;
    known: ReadonlySet<string> | null;
    entering: ReadonlySet<string>;
  }>({
    signature: null,
    known: null,
    entering: new Set(),
  });
  if (signature !== null && signature !== state.signature) {
    if (state.known === null) {
      setState({
        signature,
        known: new Set(items.map((item) => item.key)),
        entering: state.entering,
      });
    } else {
      const known = new Set(state.known);
      const entering = new Set(state.entering);
      let lastKnown = -1;
      items.forEach((item, index) => {
        if (known.has(item.key)) lastKnown = index;
      });
      items.forEach((item, index) => {
        if (known.has(item.key)) return;
        if (index > lastKnown) entering.add(item.key);
        known.add(item.key);
      });
      setState({ signature, known, entering });
    }
  }
  return state.entering;
}
