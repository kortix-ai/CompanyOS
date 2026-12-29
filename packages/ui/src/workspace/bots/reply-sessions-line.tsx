'use client';

import { getWorkspaceSession, sessionWorkState } from '@kortix/sdk';
import { findCachedWorkspaceSession, qk } from '@kortix/sdk/react';
import { ChatTeardropIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useTranslations } from '../../i18n';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle } from '../../internal/lib/session-summary';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { useSessionIds } from '../../providers/session-ids';
import type { OpenWork } from './bot-conversation-rows';
import type { ReplySession } from './reply-sessions';
import { TaskStatusGlyph } from './tasks/task-status';
import { QUIET_LINE } from './work-progress-parts';

/** One session of the list: its state, as on a task row, and its name. */
function SessionRow({ projectId, session, onOpen }: { projectId: string; session: ReplySession; onOpen: OpenWork }) {
  const t = useTranslations('markdownSessionLinks');
  const client = useQueryClient();
  // Mounts with the menu, so a reply nobody opens reads nothing.
  const { data } = useQuery({
    queryKey: qk.project.session(projectId, session.sessionId),
    queryFn: () => getWorkspaceSession(projectId, session.sessionId, { showErrors: false }),
    placeholderData: () => findCachedWorkspaceSession(client, projectId, (row) => row.session_id === session.sessionId && row.can_access !== false),
    staleTime: 60_000,
    retry: false,
  });
  const own = data ? getSessionDisplayTitle(data) : UNTITLED_SESSION_LABEL;
  const title = session.title ?? (own === UNTITLED_SESSION_LABEL ? t('untitled') : own);
  return (
    <DropdownMenuItem onSelect={() => onOpen(session.sessionId, title)}>
      {data ? (
        <TaskStatusGlyph task={{ kind: 'task', status: data.attention ? 'needs_you' : sessionWorkState(data) === 'running' ? 'working' : 'done' }} />
      ) : (
        // Not read yet, or not theirs to read: no state is claimed.
        <ChatTeardropIcon aria-hidden />
      )}
      <span className="min-w-0 truncate" title={title}>
        {title}
      </span>
    </DropdownMenuItem>
  );
}

/**
 * "2 sessions" in the line under a reply that brings the work of several
 * together. It lists them by name; a name opens that session beside the chat.
 */
export function ReplySessionsButton({ sessions, onOpen }: { sessions: readonly ReplySession[]; onOpen: OpenWork }) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  if (!projectId) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-testid="reply-sessions" className={QUIET_LINE}>
          {t('sessionsBehind', { count: sessions.length })}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-80">
        {sessions.map((session) => (
          <SessionRow key={session.sessionId} projectId={projectId} session={session} onOpen={onOpen} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
