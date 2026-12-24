'use client';

import { type ChangeRequest, getProject } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { fetchChangeRequests } from '../../files/project/api/change-requests';
import { changeRequestOutcome } from '../../files/project/change-request-outcome';
import { ChangeRequestDetailDialog } from '../../files/project/components/change-request-detail-dialog';
import { ChangeRequestStatusBadge } from '../../files/project/components/change-request-status-badge';
import { ProjectFilesProvider } from '../../files/project/context';
import { changeRequestKeys } from '../../files/project/hooks/use-change-requests';
import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { InlineMeta, InlineMetaTime } from '../../primitives/inline-meta';
import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { cn } from '../../lib/utils';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { PanelListEmpty, PanelListFailed, PanelToolbar } from './agent-panel-toolbar';
import { TaskRowsSkeleton } from './tasks/task-row';

/** Open ones first, each part newest first (pure). */
export function reviewOrder(requests: readonly ChangeRequest[]): ChangeRequest[] {
  return [...requests].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** The Review section: the change requests this Agent opened, or everyone's. A row opens the change, where it is merged or dismissed. */
export function BotPanelReview() {
  const t = useTranslations('botPage.panel');
  const locale = useLocale();
  const { projectId, agentName } = useAgentPanel();
  const view = usePanelView('review');
  const agent = view.scope === 'agent' ? agentName : undefined;
  const [openId, setOpenId] = useState<string | null>(null);
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const read = useQuery({
    // Under the list scope, so opening, merging or closing one reads this again.
    queryKey: [...changeRequestKeys.listScope(projectId), 'agent', agent ?? null],
    queryFn: () => fetchChangeRequests(projectId, 'all', agent ? { agent } : undefined),
    staleTime: 5_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });
  const reveal = useLoadReveal(!read.data);
  const requests = useMemo(
    () =>
      reviewOrder(read.data?.change_requests ?? []).filter(
        (cr) => (view.filter === 'all' || cr.status === view.filter) && (cr.title.toLowerCase().includes(view.needle) || `#${cr.number}`.includes(view.needle)),
      ),
    [read.data, view.filter, view.needle],
  );
  return (
    <>
      <PanelToolbar
        section="review"
        search={t('searchReview')}
        filter={{ label: t('filter.status'), all: t('filter.allStatuses'), options: (['open', 'merged', 'closed'] as const).map((id) => ({ id, label: t(`reviewStatus.${id}`) })) }}
      />
      {!read.data && read.isError ? (
        <PanelListFailed title={t('reviewFailed')} onRetry={() => void read.refetch()} />
      ) : !read.data ? (
        <TaskRowsSkeleton label={t('tab.review')} />
      ) : requests.length === 0 ? (
        <PanelListEmpty section="review">{t('noReview')}</PanelListEmpty>
      ) : (
        <ul aria-label={t('tab.review')} className={cn('min-h-0 flex-1 overflow-y-auto px-1.5 pb-6', reveal)}>
          {requests.map((cr) => (
            <li key={cr.cr_id}>
              <button
                type="button"
                onClick={() => setOpenId(cr.cr_id)}
                className="hover:bg-hover focus-visible:ring-ring duration-fast flex h-13 w-full items-center gap-3 rounded-lg px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-foreground truncate text-sm leading-5">{cr.title}</span>
                  <InlineMeta className="leading-4 tabular-nums">
                    <span>#{cr.number}</span>
                    <InlineMetaTime date={cr.created_at}>{relativeTime(cr.created_at, locale)}</InlineMetaTime>
                  </InlineMeta>
                </span>
                {/* Open is the normal state here: only what differs carries a badge. */}
                {changeRequestOutcome(cr).kind === 'open' ? null : <ChangeRequestStatusBadge cr={cr} />}
              </button>
            </li>
          ))}
        </ul>
      )}
      <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
        <ChangeRequestDetailDialog crId={openId} onClose={() => setOpenId(null)} onOpenChangeRequest={setOpenId} />
      </ProjectFilesProvider>
    </>
  );
}
