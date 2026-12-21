'use client';

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import Loading from '../../primitives/loading';
import { useSessionIds } from '../../providers/session-ids';
import { useUiViewerId } from '../../providers/ui-provider';
import { conversationItems, conversationRows } from './bot-conversation-items';
import { NO_UNREAD, RowView } from './bot-conversation-rows';
import { readTaskLog } from './tasks/task-thread';

/** How often the transcript re-reads: the session may still work. */
const LIVE_MS = 5_000;
const NO_KEYS: ReadonlySet<string> = new Set();

/**
 * A session My Kortix started (its "Started" line), in the chat's right panel:
 * the brief and the answers, drawn with the chat's own rows. Read from the
 * stored log (`readTaskLog`), never `/start`: opening it wakes no box.
 */
export function WorkSessionTranscript({ sessionId }: { sessionId: string }) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  const viewerId = useUiViewerId();
  const log = useQuery({
    queryKey: ['bot-work-session', projectId, sessionId],
    queryFn: () => readTaskLog(projectId as string, sessionId),
    enabled: !!projectId,
    refetchInterval: LIVE_MS,
    refetchIntervalInBackground: false,
    retry: 1,
  });
  const rows = useMemo(() => conversationRows(conversationItems(log.data ?? []), viewerId), [log.data, viewerId]);
  if (log.isLoading) return <Loading className="m-auto" />;
  if (rows.length === 0) return <p className="text-muted-foreground p-4 text-sm">{t('workNoMessages')}</p>;
  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4">
      {rows.map((row) => (
        <RowView key={row.key} row={row} enter={NO_KEYS} workHref="" sessionId={sessionId} typing={false} unread={NO_UNREAD} unsent={null} />
      ))}
    </div>
  );
}
