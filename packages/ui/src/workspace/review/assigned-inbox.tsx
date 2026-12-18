'use client';

import {
  changeRequestControlsFrom,
  getReviewInboxItem,
  mergeChangeRequest,
  REVIEW_CONTROL_ACTIONS,
  type ReviewInboxItem,
  type ReviewSegment,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { ArrowLeftIcon, CaretDownIcon, CaretUpIcon, MagnifyingGlassIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { invalidateAfterChangeRequestWrite } from '../../files/project/hooks/use-change-requests';
import { readMergeError } from '../../files/project/merge-failure';
import { useTranslations } from '../../i18n';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { useProjectCans } from '../../internal/lib/use-project-can';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { ErrorState } from '../../primitives/error-state';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';
import { Skeleton } from '../../primitives/skeleton';
import { infoToast, successToast } from '../../primitives/toast';
import { useUiPathname, useUiRouter, useUiSearchParams, useUiShallowNavigate } from '../../providers/ui-provider';
import { AssignedOutput } from './assigned-output';
import { AssignedAsk, AssignedSource } from './assigned-source';
import { useAssignedReviews } from './hooks/use-assigned-reviews';
import { itemDeepLink } from './review-actions';
import { REVIEW_BAR, ReviewCrumb } from './review-detail';
import { ReviewVisual } from './review-evidence';
import { ReviewViewMenu } from './review-view-menu';

function BulkMerge({ projectId, items }: { projectId: string; items: ReviewInboxItem[] }) {
  const t = useTranslations('hardcodedUi.reviewRisk');
  const review = useTranslations('hardcodedUi.assignedReview');
  const qc = useQueryClient();
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const [snapshot, setSnapshot] = useState<ReviewInboxItem[]>([]);
  const [progress, setProgress] = useState<number>();
  const stop = useRef(false);
  const eligible = items.filter(({ kind, status, risk, main_visual: visual }) =>
    kind === 'change_request' && status === 'needs_you' && risk === 'low' && visual.ready && visual.head && visual.base,
  );
  const merge = async () => {
    if (progress !== undefined || !snapshot.length || !changeRequestControlsFrom(cans).canMerge) return;
    stop.current = false;
    setProgress(0);
    let merged = 0;
    let attempted = 0;
    let stale = false;
    for (const item of snapshot) {
      if (stop.current) break;
      try {
        await mergeChangeRequest(projectId, item.source_key, {
          max_risk: 'low',
          expected_head_sha: item.main_visual.head,
          expected_base_sha: item.main_visual.base,
        });
        merged++;
      } catch (error) {
        // A successful merge may have moved a shared base. Never silently repin the next change.
        const { code } = readMergeError(error);
        if (code === 'CR_REVIEW_REQUIRED' || code === 'CR_HEAD_MOVED') stale = true;
      }
      setProgress(++attempted);
    }
    if (attempted < snapshot.length) infoToast(t('stopped', { merged, left: snapshot.length - attempted }));
    else if (merged === snapshot.length) successToast(t('doneAll', { count: merged }));
    else {
      const result = t('doneSome', { merged, skipped: snapshot.length - merged });
      infoToast(stale ? result + '. ' + review('stale') : result);
    }
    setProgress(undefined);
    setSnapshot([]);
    invalidateAfterChangeRequestWrite(qc, projectId);
    void qc.invalidateQueries({ queryKey: qk.project.reviewItemsScope(projectId) });
  };
  if (progress !== undefined) return (
    <div className="flex items-center justify-between px-3 pb-1 text-sm" role="status">
      {t('merging', { done: progress, total: snapshot.length })}
      <Button variant="ghost" onClick={() => { stop.current = true; }}>{t('stop')}</Button>
    </div>
  );
  if (!changeRequestControlsFrom(cans).canMerge || (!eligible.length && !snapshot.length)) return null;
  return (
    <div className="flex items-center justify-between gap-2 px-3 pb-1 text-sm">
      <span className="text-muted-foreground">{t('sectionTitle')}</span>
      <Button variant="secondary" onClick={() => setSnapshot(eligible)}>{t('confirmAction', { count: eligible.length })}</Button>
      <ConfirmDialog
        open={snapshot.length > 0}
        onOpenChange={(open) => { if (!open && progress === undefined) setSnapshot([]); }}
        title={t('confirmTitle', { count: snapshot.length })}
        description={t('confirmDescription')}
        confirmLabel={t('confirmAction', { count: snapshot.length })}
        confirmVariant="default"
        onConfirm={merge}
      />
    </div>
  );
}

export function AssignedInbox({ projectId, projectName }: { projectId: string; projectName: string }) {
  const page = useTranslations('hardcodedUi.reviewPage');
  const t = useTranslations('hardcodedUi.assignedReview');
  const router = useUiRouter();
  const navigate = useUiShallowNavigate();
  const params = useUiSearchParams();
  const path = useUiPathname();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const view = params?.get('view');
  const status: ReviewSegment = view === 'waiting' || view === 'done' ? view : 'needs_you';
  const inbox = useAssignedReviews(projectId, { status });
  const filter = search.trim().toLocaleLowerCase();
  const rows = (inbox.page?.items ?? []).filter((item) => item.ask.toLocaleLowerCase().includes(filter));
  const explicitId = params?.get('id');
  const id = explicitId || rows[0]?.id;
  const position = rows.findIndex((row) => row.id === id);
  const selected = rows[position];
  const legacy = id?.startsWith('cr:') || id?.startsWith('call:');
  const scope = qk.project.reviewItemsScope(projectId);
  // A deep link, or a decision that just left the list, can refer to another page.
  const detail = useQuery({
    queryKey: [...scope, 'evidence', id, undefined],
    queryFn: () => getReviewInboxItem(projectId, id!),
    enabled: !!id && !selected && !legacy,
    retry: false,
  });
  const row = selected ?? detail.data?.item;
  const sourceId = legacy ? id : row?.kind === 'change_request' ? 'cr:' + row.source_key
    : row?.kind === 'connector' || row?.kind === 'tool' ? 'call:' + row.source_key : undefined;

  function open(itemId?: string, segment = status) {
    const next = new URLSearchParams(params?.toString());
    if (itemId) next.set('id', itemId);
    else next.delete('id');
    if (segment === 'needs_you') next.delete('view');
    else next.set('view', segment);
    navigate(next.size ? path + '?' + next : path, { replace: true });
  }

  const previous = position > 0 ? () => open(rows[position - 1]!.id) : undefined;
  const next = rows[position + 1] ? () => open(rows[position + 1]!.id) : undefined;
  function onResolved() {
    void qc.invalidateQueries({ queryKey: scope });
    open(rows[position + 1]?.id ?? rows[position - 1]?.id);
  }
  const viewMenu = (
    <ReviewViewMenu
      view={status}
      counts={inbox.page?.counts ?? {}}
      hasQuestions={false}
      onViewChange={(value) => {
        if (value === 'questions') return;
        setSearch('');
        open(undefined, value);
      }}
    />
  );
  const back = (
    <Button variant="ghost" size="icon" className="@3xl/inbox:hidden" aria-label={page('peek.show')} onClick={() => open()}>
      <ArrowLeftIcon />
    </Button>
  );
  const tools = (
    <>
      <Button variant="ghost" size="icon" disabled={!previous} aria-label={page('previous')} onClick={previous}><CaretUpIcon /></Button>
      <Button variant="ghost" size="icon" disabled={!next} aria-label={page('next')} onClick={next}><CaretDownIcon /></Button>
    </>
  );
  return (
    <div className="@container/inbox flex min-h-0 flex-1">
      <aside
        aria-label={page('peek.title')}
        className={cn('border-border flex min-h-0 w-full shrink-0 flex-col @3xl/inbox:w-80 @3xl/inbox:border-r @5xl/inbox:w-96', explicitId && 'hidden @3xl/inbox:flex')}
      >
        <header className={REVIEW_BAR}>
          <SidebarToggle />
          <ReviewCrumb viewMenu={viewMenu} />
        </header>
        <div className="p-3">
          <InputGroupSearch>
            <InputGroupSearchIcon><MagnifyingGlassIcon /></InputGroupSearchIcon>
            <InputGroupSearchInput
              value={search}
              aria-label={t('search')}
              placeholder={t('search')}
              onChange={(event) => {
                setSearch(event.target.value);
                if (explicitId) open();
              }}
            />
          </InputGroupSearch>
        </div>
        <BulkMerge projectId={projectId} items={rows} />
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {inbox.isLoading && <Skeleton className="h-32 w-full" />}
          {inbox.isError && <ErrorState title={t('unavailable')} action={<Button variant="outline" onClick={() => void inbox.refetch()}>{t('retry')}</Button>} />}
          {!inbox.isLoading && !inbox.isError && rows.length === 0 && (
            <p className="text-muted-foreground px-2 py-4 text-sm">{filter ? page('filter.emptyTitle') : page('empty.' + status + '.title')}</p>
          )}
          {rows.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.ask}
              aria-current={id === item.id ? 'true' : undefined}
              className="hover:bg-muted focus-visible:ring-ring aria-current:bg-accent flex w-full min-w-0 items-center gap-3 rounded-lg p-2 text-left text-sm focus-visible:ring-2"
              onClick={() => open(item.id)}
            >
              <ReviewVisual item={item} />
              <span className="line-clamp-3 min-w-0 leading-5 [overflow-wrap:anywhere]">{item.ask}</span>
            </button>
          ))}
          {inbox.hasNextPage && (
            <Button variant="ghost" className="mt-2 w-full" disabled={inbox.isFetchingNextPage} onClick={() => void inbox.fetchNextPage()}>{page('loadMore')}</Button>
          )}
        </div>
      </aside>
      <section className={cn('min-w-0 flex-1 flex-col', explicitId ? 'flex' : 'hidden @3xl/inbox:flex')}>
        {!sourceId?.startsWith('cr:') && (
          <header className={REVIEW_BAR}>
            {back}
            <span className="min-w-0 flex-1 truncate px-1.5 text-sm">{row?.ask ?? page('review')}</span>
            {tools}
          </header>
        )}
        <div key={id} className={cn('min-h-0 flex-1', sourceId?.startsWith('cr:') ? 'flex flex-col' : 'overflow-y-auto')}>
          {sourceId ? (
            <AssignedSource
              projectId={projectId}
              projectName={projectName}
              sourceId={sourceId}
              row={row}
              viewMenu={viewMenu}
              lead={back}
              previous={previous}
              next={next}
              onResolved={onResolved}
              onOpenSession={(session) => {
                const href = itemDeepLink(projectId, session);
                if (href) router.push(href);
              }}
            />
          ) : row?.kind === 'output' ? (
            <AssignedOutput projectId={projectId} id={row.id} onCommitted={() => open(row.id)} />
          ) : row ? (
            <AssignedAsk item={row} onResolved={onResolved} />
          ) : detail.isError ? (
            <ErrorState title={t('unavailable')} action={<Button variant="outline" onClick={() => void detail.refetch()}>{t('retry')}</Button>} />
          ) : detail.isLoading || inbox.isLoading ? (
            <div className="p-6"><Skeleton className="aspect-video w-full rounded-lg" /></div>
          ) : (
            <p className="text-muted-foreground p-8 text-center text-sm">{filter ? page('filter.emptyTitle') : page('empty.' + status + '.description')}</p>
          )}
        </div>
      </section>
    </div>
  );
}
