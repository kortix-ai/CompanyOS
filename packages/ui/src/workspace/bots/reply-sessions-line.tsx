'use client';

import { getWorkspaceSession, sessionWorkState } from '@kortix/sdk';
import { findCachedWorkspaceSession, qk } from '@kortix/sdk/react';
import { ChatTeardropDotsIcon, ChatTeardropIcon, ChatsTeardropIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle } from '../../internal/lib/session-summary';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import { useSessionIds } from '../../providers/session-ids';
import type { OpenWork } from './bot-conversation-rows';
import type { ReplySession } from './reply-sessions';

/** One session of the list: its name, and three dots in its glyph while it works or waits for an answer. */
function SessionRow({ projectId, session, onOpen }: { projectId: string; session: ReplySession; onOpen: OpenWork }) {
  const t = useTranslations('markdownSessionLinks');
  const client = useQueryClient();
  // Mounts with the card, so a reply nobody rests on reads nothing.
  const { data } = useQuery({
    queryKey: qk.project.session(projectId, session.sessionId),
    queryFn: () => getWorkspaceSession(projectId, session.sessionId, { showErrors: false }),
    placeholderData: () => findCachedWorkspaceSession(client, projectId, (row) => row.session_id === session.sessionId && row.can_access !== false),
    staleTime: 60_000,
    retry: false,
  });
  const own = data ? getSessionDisplayTitle(data) : UNTITLED_SESSION_LABEL;
  const title = session.title ?? (own === UNTITLED_SESSION_LABEL ? t('untitled') : own);
  const Glyph = data && (data.attention || sessionWorkState(data) === 'running') ? ChatTeardropDotsIcon : ChatTeardropIcon;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(session.sessionId, title)}
        className="hover:bg-muted focus-visible:ring-ring duration-fast flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors outline-none focus-visible:ring-2"
      >
        <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
        <span className="min-w-0 truncate" title={title}>
          {title}
        </span>
      </button>
    </li>
  );
}

/**
 * "2 sessions" over a reply that brings the work of several together, joined
 * to it by a short curve. Resting on it, or a click, lists them by name; a
 * name opens that session beside the chat.
 */
export function ReplySessionsLine({ sessions, onOpen }: { sessions: readonly ReplySession[]; onOpen: OpenWork }) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  if (!projectId) return null;
  return (
    <div data-testid="reply-sessions" className="flex h-6 items-end gap-1 pl-3">
      {/* The curve starts at the bubble's edge and turns into the words. */}
      <span aria-hidden className="border-muted-foreground/40 h-3 w-3 shrink-0 rounded-tl-lg border-t border-l" />
      <HoverCard openDelay={150} closeDelay={150}>
        <HoverCardTrigger asChild>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground data-[state=open]:text-foreground focus-visible:ring-ring duration-fast flex h-5 items-center gap-1.5 rounded-md px-1 text-xs tabular-nums transition-colors outline-none focus-visible:ring-2"
          >
            <ChatsTeardropIcon aria-hidden className="size-3.5 shrink-0" />
            {t('sessionsBehind', { count: sessions.length })}
          </button>
        </HoverCardTrigger>
        <HoverCardContent side="top" align="start" className="w-fit max-w-80 min-w-48 p-1">
          <ul className="flex max-h-64 flex-col overflow-y-auto">
            {sessions.map((session) => (
              <SessionRow key={session.sessionId} projectId={projectId} session={session} onOpen={onOpen} />
            ))}
          </ul>
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}
