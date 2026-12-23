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
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { InlineMeta, InlineMetaTime } from '../../primitives/inline-meta';
import { PanelEmpty } from './bot-panel-empty';
import { TaskRowsSkeleton } from './tasks/task-row';

/** Open ones first, each part newest first (pure). */
export function reviewOrder(requests: readonly ChangeRequest[]): ChangeRequest[] {
  return [...requests].sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** The Review tab: the change requests the Agent opened. A row opens the change, where it is merged or dismissed. */
export function BotPanelReview({ projectId, agentName }: { projectId: string; agentName: string }) {
  const t = useTranslations('botPage.panel');
  const tPage = useTranslations('botPage');
  const locale = useLocale();
  const [openId, setOpenId] = useState<string | null>(null);
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const read = useQuery({
    // Under the list scope, so opening, merging or closing one reads this again.
    queryKey: [...changeRequestKeys.listScope(projectId), 'agent', agentName],
    queryFn: () => fetchChangeRequests(projectId, 'all', { agent: agentName }),
    staleTime: 5_000,
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
  });
  const requests = useMemo(() => reviewOrder(read.data?.change_requests ?? []), [read.data]);

  if (!read.data && read.isError)
    return (
      <ErrorState
        size="sm"
        className="py-12"
        title={t('reviewFailed')}
        action={
          <Button variant="outline" onClick={() => void read.refetch()}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  if (!read.data) return <TaskRowsSkeleton label={t('tab.review')} />;
  if (requests.length === 0) return <PanelEmpty>{t('noReview')}</PanelEmpty>;
  return (
    <>
      <ul aria-label={t('tab.review')} className="min-h-0 flex-1 overflow-y-auto px-1.5 pt-1 pb-6">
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
      <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
        <ChangeRequestDetailDialog crId={openId} onClose={() => setOpenId(null)} onOpenChangeRequest={setOpenId} />
      </ProjectFilesProvider>
    </>
  );
}
