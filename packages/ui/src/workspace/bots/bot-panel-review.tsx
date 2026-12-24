'use client';

import type { ChangeRequest } from '@kortix/sdk';
import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { fetchChangeRequests } from '../../files/project/api/change-requests';
import { ChangeRequestGlyph, useChangeRequestState } from '../../internal/components/change-request-glyph';
import type { ChangeRequestList } from '../../files/project/hooks/use-change-requests';
import { changeRequestKeys } from '../../files/project/hooks/use-change-requests';
import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { cn } from '../../lib/utils';
import { InlineMeta, InlineMetaTime } from '../../primitives/inline-meta';
import { ChangeRequestOverPage } from '../workspace-change-request';
import { useAgentPanel, usePanelView, type PanelScope } from './agent-panel-context';
import { PanelListEmpty, PanelListFailed, PanelToolbar, ScopeToggle } from './agent-panel-toolbar';
import { ReviewPanelFilter } from './review-panel-filter';
import { changedFiles, listedAgents, reviewMatches, reviewOrder, useReviewPanelView, type ReviewSort } from './review-panel-view';
import { TaskRowsSkeleton } from './tasks/task-row';

/** The server's largest page; ten of them is the most a list reads. */
const PAGE = 500;
const PAGES = 10;

/** Every change request of one Agent, or of all, in the shape each cached list has (opening a change looks for it in them): an order or a date range over the first page alone would be wrong. */
async function readAll(projectId: string, agent: string | null): Promise<ChangeRequestList> {
  const rows: ChangeRequest[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < PAGES; page += 1) {
    const read = await fetchChangeRequests(projectId, 'all', { limit: PAGE, ...(agent ? { agent } : {}), ...(cursor ? { cursor } : {}) });
    rows.push(...read.change_requests);
    if (!read.next_cursor) break;
    cursor = read.next_cursor;
  }
  return { change_requests: rows };
}

/** One result for every Agent's read. */
const joinReads = (reads: UseQueryResult<ChangeRequestList>[]) => ({
  loading: reads.some((one) => !one.data && !one.isError),
  failed: reads.some((one) => !one.data && one.isError),
  rows: reads.flatMap((one) => one.data?.change_requests ?? []),
});

/** The Review section: the change requests this Agent opened, or other Agents'. A row opens the change, where it is merged or dismissed. */
export function BotPanelReview() {
  const t = useTranslations('botPage.panel');
  const { projectId, bot, agentName } = useAgentPanel();
  const { scope, needle, set } = usePanelView('review');
  const view = useReviewPanelView(`${projectId}:${bot.bot_id}`);
  const listed = listedAgents(scope, view.agents, agentName);
  const [openId, setOpenId] = useState<string | null>(null);
  const client = useQueryClient();
  const listKey = [...changeRequestKeys.listScope(projectId), 'agent'];
  const read = useQueries({
    queries: (listed.length > 0 ? listed : [null]).map((agent) => ({
      // Under the list scope, so opening, merging or closing one reads this again.
      queryKey: [...listKey, agent, 'every-page'],
      queryFn: () => readAll(projectId, agent),
      staleTime: 5_000,
      // A long list is a large answer: it is read again less often.
      refetchInterval: (query: { state: { data?: ChangeRequestList } }) => ((query.state.data?.change_requests.length ?? 0) > 100 ? 60_000 : 15_000),
      refetchIntervalInBackground: false,
    })),
    combine: joinReads,
  });
  const reveal = useLoadReveal(read.loading);
  const requests = useMemo(
    () => reviewOrder(read.rows.filter((cr) => reviewMatches(cr, needle, { statuses: view.statuses, dates: view.dates })), view.sort, view.direction),
    [read.rows, needle, view.statuses, view.dates, view.sort, view.direction],
  );
  const setScope = (next: PanelScope) => {
    set({ scope: next });
    view.set({ agents: [] });
  };
  return (
    <>
      <PanelToolbar section="review" search={t('searchReview')} scope={<ScopeToggle section="review" value={view.agents.length > 0 ? 'some' : scope} onChange={setScope} />}>
        <ReviewPanelFilter projectId={projectId} own={agentName} listed={listed} view={view} onScope={setScope} />
      </PanelToolbar>
      {read.failed ? (
        <PanelListFailed title={t('reviewFailed')} onRetry={() => void client.refetchQueries({ queryKey: listKey, type: 'active' })} />
      ) : read.loading && requests.length === 0 ? (
        <TaskRowsSkeleton label={t('tab.review')} />
      ) : requests.length === 0 ? (
        <PanelListEmpty section="review" narrowed={view.statuses.length > 0 || view.agents.length > 0 || !!view.dates.from} onClear={view.clear}>
          {t('noReview')}
        </PanelListEmpty>
      ) : (
        <ul aria-label={t('tab.review')} aria-busy={read.loading} className={cn('min-h-0 flex-1 overflow-y-auto px-1.5 pb-6', reveal)}>
          {requests.map((cr) => (
            <li key={cr.cr_id}>
              <ReviewRow cr={cr} sort={view.sort} onOpen={() => setOpenId(cr.cr_id)} />
            </li>
          ))}
        </ul>
      )}
      <ChangeRequestOverPage projectId={projectId} crId={openId} onChange={setOpenId} />
    </>
  );
}

/** One change: the icon's shape and colour say what happened to it. The facts under the title include the one the list is sorted by. */
function ReviewRow({ cr, sort, onOpen }: { cr: ChangeRequest; sort: ReviewSort; onOpen: () => void }) {
  const t = useTranslations('markdownChangeRequestLinks');
  const locale = useLocale();
  const state = useChangeRequestState(cr);
  const files = sort === 'files' ? changedFiles(cr) : null;
  const at = sort === 'updated' ? cr.updated_at : cr.created_at;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="hover:bg-hover focus-visible:ring-ring duration-fast flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      <span title={state} className="flex shrink-0">
        <ChangeRequestGlyph cr={cr} />
        <span className="sr-only">{state}</span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-foreground truncate text-sm leading-5">{cr.title}</span>
        <InlineMeta className="leading-4 tabular-nums">
          <span>#{cr.number}</span>
          {files !== null ? <span>{t('files', { count: files })}</span> : null}
          <InlineMetaTime date={at}>{relativeTime(at, locale)}</InlineMetaTime>
        </InlineMeta>
      </span>
    </button>
  );
}
