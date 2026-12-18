'use client';

import {
  ApiError, actReviewInboxItem, getReviewInboxItem,
  type ReviewInboxAction, type ReviewInboxItem,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { CaretDownIcon, CheckIcon, ClockCounterClockwiseIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { relativeTime } from '../../internal/lib/relative-time';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { Button } from '../../primitives/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import { Skeleton } from '../../primitives/skeleton';
import { Textarea } from '../../primitives/textarea';
import { EvidenceIcon, ReviewEvidence } from './review-evidence';

export function AssignedOutput({ projectId, id, onCommitted }: {
  projectId: string;
  id: string;
  onCommitted: () => void;
}) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const qc = useQueryClient();
  const [revision, setRevision] = useState<number>();
  const scope = qk.project.reviewItemsScope(projectId);
  const query = useQuery({
    queryKey: [...scope, 'evidence', id, revision],
    queryFn: () => getReviewInboxItem(projectId, id, revision),
    retry: false,
    staleTime: 0,
    refetchInterval: ({ state }) => {
      const item = state.data?.item;
      if (revision || !item) return false;
      const delivery = item.events?.findLast((event) => event.delivery)?.delivery;
      if (delivery === 'queued' || delivery === 'running') return 3_000;
      return item.status === 'done' ? false : 10_000;
    },
  });
  const item = query.data?.item;
  if (query.isError) {
    return <ErrorState title={t('unavailable')} action={<Button variant="outline" onClick={() => void query.refetch()}>{t('retry')}</Button>} />;
  }
  if (!item) return <div className="p-6"><Skeleton className="aspect-video w-full rounded-lg" /></div>;
  const shown = item.revision ?? item.current_revision;
  return (
    <OutputRevision
      key={`${id}:${shown}`}
      item={item}
      shown={shown}
      onSelect={(next) => setRevision(next === item.current_revision ? undefined : next)}
      onCommitted={(result) => {
        qc.setQueryData([...scope, 'evidence', id, undefined], { item: result });
        void qc.invalidateQueries({ queryKey: scope });
        onCommitted();
      }}
    />
  );
}

function OutputRevision({ item, shown, onSelect, onCommitted }: {
  item: ReviewInboxItem;
  shown: number;
  onSelect: (revision: number) => void;
  onCommitted: (result: ReviewInboxItem) => void;
}) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const bulk = useTranslations('hardcodedUi.reviewBulk');
  const deck = useTranslations('hardcodedUi.reviewDeck');
  const composer = useTranslations('hardcodedUi.reviewV2.composer');
  const outcome = useTranslations('hardcodedUi.reviewOutcome');
  const page = useTranslations('hardcodedUi.reviewPage');
  const locale = useLocale();
  const qc = useQueryClient();
  const parts = item.parts ?? [];
  const [index, setIndex] = useState(() => Math.max(0, parts.findIndex((part) =>
    part.path === item.main_visual.path && part.type === item.main_visual.type && part.ref === item.main_visual.ref)));
  const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
  const onReady = useCallback((ready: boolean) => setSeen((previous) => {
    if (previous.has(index) === ready) return previous;
    const next = new Set(previous);
    if (ready) next.add(index);
    else next.delete(index);
    return next;
  }), [index]);
  const [mode, setMode] = useState<'comment' | 'changes'>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ signature: string; key: string } | null>(null);
  const current = shown === item.current_revision;
  const writable = current && item.status === 'needs_you' && item.phase === 'human_review';
  const viewed = parts.length > 0 && parts.every((_, i) => seen.has(i));
  const events = item.events ?? [];
  const delivery = events.findLast((event) => event.revision === shown && event.delivery)?.delivery;
  const feedback = events.findLast((event) => event.revision <= shown && event.event_type === 'changes' && event.body);

  async function decide(verdict: ReviewInboxAction['verdict']) {
    if (busy || !writable || (verdict === 'approve' && !viewed)) return;
    const body = { expected_revision: shown, verdict, ...(note.trim() && mode ? { feedback: note.trim() } : {}) };
    const signature = JSON.stringify(body);
    if (pending.current?.signature !== signature) pending.current = { signature, key: randomUUID() };
    setBusy(true);
    setError('');
    try {
      const result = await actReviewInboxItem(item.project_id, item.id, { ...body, key: pending.current.key });
      pending.current = null;
      setMode(undefined);
      setNote('');
      onCommitted(result.item);
    } catch (err) {
      const stale = err instanceof ApiError && err.status === 409;
      setError(stale ? t('stale') : composer('failed'));
      if (stale) void qc.invalidateQueries({ queryKey: qk.project.reviewItemsScope(item.project_id) });
    } finally {
      setBusy(false);
    }
  }

  const deliveryLabel = (state: string) => {
    switch (state) {
      case 'delivered': return t('sent');
      case 'queued':
      case 'running': return t('queued');
      case 'skipped': return t('skipped');
      default: return t('failed');
    }
  };
  const eventLabel = (type: string) => {
    switch (type) {
      case 'submitted': return t('submitted');
      case 'changes': return t('revision');
      case 'approve': return t('approved');
      case 'agent_pass': return t('agentPass');
      case 'dismiss': return outcome('status.dismissed');
      case 'comment': return t('comment');
      default: return t('feedback');
    }
  };
  const revisionLabel = t('version', { n: shown });
  const part = parts[index];
  return (
    <div className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-4 px-4 pt-6 sm:px-7">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 flex-1 text-xl font-medium text-pretty [overflow-wrap:anywhere]">{item.ask}</h1>
        {item.current_revision > 1 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button disabled={busy} variant="outline">{revisionLabel}<CaretDownIcon /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={String(shown)} onValueChange={(value) => onSelect(Number(value))}>
                {Array.from({ length: item.current_revision }, (_, i) => item.current_revision - i).map((n) => (
                  <DropdownMenuRadioItem key={n} value={String(n)}>{t('version', { n })}</DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : <span className="text-muted-foreground text-sm">{revisionLabel}</span>}
      </div>
      <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm">
        <AgentMark slug={item.origin_agent} />
        <span className="text-foreground">{item.origin_agent}</span>
        <time dateTime={item.updated_at}>{relativeTime(item.updated_at, locale)}</time>
        {current && item.outcome === 'approved' && <span className="text-foreground inline-flex items-center gap-1"><CheckIcon className="size-4" />{t('approved')}</span>}
        {current && item.status === 'waiting' && <span>{item.phase === 'changes_requested' ? t('revision') : page('view.waiting')}</span>}
        {delivery && <span role="status">{deliveryLabel(delivery)}</span>}
      </div>
      {feedback && (
        <blockquote className="border-border border-l-2 pl-3 text-sm">
          <p className="text-muted-foreground mb-1 text-xs">{feedback.actor_agent} · {t('version', { n: feedback.revision })} · {t('revision')}</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{feedback.body}</p>
        </blockquote>
      )}
      <div role="group" aria-label={t('select')} className="flex flex-wrap items-center gap-1">
        {parts.map((file, i) => {
          const label = file.type === 'kortix_doc' ? file.title?.trim() || page('filter.output.doc')
            : file.path?.split('/').pop() || (file.type === 'diff' ? outcome('changes') : file.type);
          return (
            <Button
              key={i}
              variant={index === i ? 'secondary' : 'ghost'}
              onClick={() => setIndex(i)}
              aria-pressed={index === i}
              title={file.type === 'kortix_doc' ? label : file.path ?? label}
              className="min-w-0 max-w-full"
            >
              <EvidenceIcon type={file.type} />
              <span className="truncate">{label}</span>
              {seen.has(i) && <CheckIcon className="text-muted-foreground" />}
            </Button>
          );
        })}
      </div>
      {part && <ReviewEvidence key={index} projectId={item.project_id} part={part} onReady={onReady} />}
      <details className="mb-3 text-sm">
        <summary className="text-muted-foreground hover:text-foreground flex w-fit cursor-pointer items-center gap-2">
          <ClockCounterClockwiseIcon className="size-4" />{t('history')} · {events.length}
        </summary>
        <ol className="mt-2 space-y-3 pl-1">
          {events.map((event, i) => (
            <li key={event.id ?? i} className="border-border border-l pl-3">
              <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                {event.actor_agent && <><AgentMark slug={event.actor_agent} /><span>{event.actor_agent}</span></>}
                <span>{eventLabel(event.event_type)}</span>
                {event.delivery && <span>{deliveryLabel(event.delivery)}</span>}
                <span>{t('version', { n: event.revision })}</span>
                <time dateTime={event.created_at}>{relativeTime(event.created_at, locale)}</time>
              </div>
              {event.body && <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{event.body}</p>}
            </li>
          ))}
        </ol>
      </details>
      {writable && (
        <div className="bg-background border-border sticky bottom-0 mt-auto flex flex-col gap-2 border-t py-3">
          {error && <p role="alert" className="text-destructive text-center text-sm">{error}</p>}
          {mode && (
            <Textarea
              autoFocus
              aria-label={t('feedback')}
              value={note}
              disabled={busy}
              maxLength={4000}
              onChange={(event) => setNote(event.target.value)}
              placeholder={mode === 'changes' ? deck('whatShouldChange') : t('addNote')}
            />
          )}
          <div className="flex flex-wrap items-center justify-center gap-2">
            {mode ? (
              <>
                <Button variant="outline" disabled={busy} onClick={() => { setMode(undefined); setError(''); }}>{deck('cancel')}</Button>
                <Button disabled={busy || !note.trim()} onClick={() => void decide(mode)}>{mode === 'changes' ? t('changes') : t('comment')}</Button>
              </>
            ) : (
              <>
                <Button variant="ghost" disabled={busy} onClick={() => setMode('comment')}>{t('comment')}</Button>
                <Button variant="outline" disabled={busy} onClick={() => setMode('changes')}>{t('changes')}</Button>
                <Button disabled={busy || !viewed} onClick={() => void decide('approve')}>{bulk('approve')} · {revisionLabel}</Button>
              </>
            )}
          </div>
          {!viewed && !mode && <p className="text-muted-foreground text-center text-xs">{t('inspect')}</p>}
        </div>
      )}
    </div>
  );
}
