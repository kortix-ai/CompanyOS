'use client';

import {
  type ApiReviewAnchor,
  type ApiReviewWork,
  type ApiReviewWorkEvent,
  type ReviewWorkAction,
  actReviewItem,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { ArrowsOutIcon, CaretDownIcon, DotsThreeIcon } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useId, useRef, useState } from 'react';
import { getFileCategory } from '../../files/viewer/preview-policy';
import { useLocale, useTranslations } from '../../i18n';
import { useAccountMembers } from '../../internal/account-hub/use-account-members';
import { useBillingAccountId } from '../../internal/stores/billing-account-context';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Input } from '../../primitives/input';
import { Textarea } from '../../primitives/textarea';
import { useUiViewerId } from '../../providers/ui-provider';
import { ChangeOutputPreview } from './change-output-preview';
import { invalidateReviewInbox } from './hooks/use-review-items';
import type { ReviewItem } from './types';
import { WorkPreview } from './work-preview';

type Mode = 'ask' | 'changes' | 'comment' | 'reject';
type Output = Extract<ReviewItem, { kind: 'output' }>;
type Draft = {
  mode: Mode;
  revision: number;
  anchor: ApiReviewAnchor;
  feedback: string;
};
interface WorkReviewProps {
  projectId: string;
  item: Output;
  work: ApiReviewWork;
}

function timestamp(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

function describePlace(anchor: ApiReviewAnchor) {
  if (anchor.ms != null) return timestamp(anchor.ms);
  if (anchor.x != null && anchor.y != null)
    return Math.round(anchor.x * 100) + '%, ' + Math.round(anchor.y * 100) + '%';
  return anchor.location ?? '';
}

function History({
  work,
  agent,
  onOpen,
}: {
  work: ApiReviewWork;
  agent: string;
  onOpen: (event: ApiReviewWorkEvent) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const locale = useLocale();
  const viewer = useUiViewerId();
  const { emailByUserId } = useAccountMembers(useBillingAccountId());
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">{t('history')}</h2>
      <ol className="space-y-4">
        {work.events.map((event) => {
          const actor =
            event.agent_name ||
            (event.kind === 'submitted'
              ? agent
              : viewer === event.actor_id
                ? t('you')
                : emailByUserId.get(event.actor_id) || t('reviewer'));
          const place = event.anchor ? describePlace(event.anchor) : '';
          const time = new Date(event.at);
          return (
            <li key={event.id} className="space-y-1 text-sm wrap-anywhere">
              <div className="flex flex-wrap items-center gap-x-1.5">
                <span className="font-medium">{actor}</span>
                <span>{t(`event.${event.kind}`)}</span>
                <Button variant="link" className="h-auto max-w-full text-start whitespace-normal wrap-anywhere" onClick={() => onOpen(event)}>
                  {t('version', { number: event.revision })}
                  {place && ' · ' + place}
                </Button>
                <time
                  className="text-muted-foreground ms-auto text-xs tabular-nums"
                  dateTime={event.at}
                >
                  {time.toLocaleString(locale, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}
                </time>
              </div>
              {event.anchor && work.files.length > 1 && (
                <p className="text-muted-foreground text-xs">{event.anchor.path}</p>
              )}
              {event.feedback && <p className="whitespace-pre-wrap">{event.feedback}</p>}
              {event.delivery && (
                <p className="text-muted-foreground text-xs">{t(`delivery.${event.delivery}`)}</p>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function FeedbackEditor({
  activeDraft,
  setDraft,
  saving,
  feedbackAllowed,
  onSend,
  onCancel,
}: {
  activeDraft: Draft;
  setDraft: (draft: Draft) => void;
  saving: boolean;
  feedbackAllowed: boolean;
  onSend: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const textId = useId();
  const locationId = useId();
  const kind = getFileCategory(activeDraft.anchor.path);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (feedbackAllowed && activeDraft.feedback.trim()) onSend();
      }}
    >
      <div className="space-y-1.5">
        <label htmlFor={textId} className="text-sm font-medium">
          {t(`mode.${activeDraft.mode}`)}
        </label>
        <Textarea
          id={textId}
          autoFocus
          required
          maxLength={2000}
          value={activeDraft.feedback}
          readOnly={!feedbackAllowed || saving}
          onChange={(e) => setDraft({ ...activeDraft, feedback: e.target.value })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-muted-foreground text-sm" htmlFor={locationId}>
          {t('location')}
        </label>
        <Input
          id={locationId}
          className="min-w-0 flex-1"
          maxLength={200}
          readOnly={!feedbackAllowed || saving}
          value={describePlace(activeDraft.anchor)}
          onChange={(e) =>
            setDraft({
              ...activeDraft,
              anchor: {
                path: activeDraft.anchor.path,
                location: e.target.value || undefined,
              },
            })
          }
        />
      </div>
      {kind === 'image' && <p className="text-muted-foreground text-sm">{t('pin')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" type="button" disabled={saving} onClick={onCancel}>
          {t('cancel')}
        </Button>
        {feedbackAllowed && (
          <Button type="submit" disabled={saving || !activeDraft.feedback.trim()}>
            {t(`send.${activeDraft.mode}`)}
          </Button>
        )}
      </div>
    </form>
  );
}

function submittedAnchor(anchor: ApiReviewAnchor) {
  const location = anchor.location?.trim();
  const kind = getFileCategory(anchor.path);
  if (location && (kind === 'video' || kind === 'audio')) {
    const match = location.match(/^(\d{1,6}):([0-5]\d)$/);
    if (match) return { path: anchor.path, ms: (Number(match[1]) * 60 + Number(match[2])) * 1000 };
  }
  return { ...anchor, location: location || undefined };
}

/** Keep this version selected even if a new one arrives while the reviewer is typing. */
export function WorkReview({ projectId, item, work }: WorkReviewProps) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const viewer = useUiViewerId();
  const { emailByUserId } = useAccountMembers(useBillingAccountId());
  const reviewer = viewer === work.reviewer_id ? t('you') : emailByUserId.get(work.reviewer_id);
  const [revision, setRevision] = useState(work.revision);
  const [path, setPath] = useState(work.files[0]?.path);
  const [compare, setCompare] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [mark, setMark] = useState<ApiReviewAnchor>();
  const [read, setRead] = useState<Set<string>>(new Set());
  const [receipt, setReceipt] = useState<ApiReviewWorkEvent>();
  const preview = useRef<HTMLDivElement>(null);
  const activePreview = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const busy = useRef(false);
  const latest = revision === work.revision;
  const submissions = work.events.filter((event) => event.kind === 'submitted');
  const past = submissions.find((event) => event.revision === revision);
  const files = latest ? work.files : (past?.files ?? []);
  const file = files.find((candidate) => candidate.path === path) ?? files[0];
  const earlier = submissions.find((event) => event.revision === revision - 1);
  const requested = work.events.find((event) => event.kind === 'changes' && event.revision === revision - 1);
  const requestedPlace = requested?.anchor && describePlace(requested.anchor);
  const before = earlier?.files?.find((candidate) => candidate.path === file?.path);
  const next = latest ? work.next : past?.next;
  const fileKey = (name: string) => JSON.stringify([revision, name]);
  const currentKey = fileKey(file?.path ?? '');
  const inspected = files.every((candidate) => read.has(fileKey(candidate.path)));
  const onStatus = useCallback(
    (status: 'ready' | 'loading' | 'error') => {
      setRead((prev) => {
        if (prev.has(currentKey) === (status === 'ready')) return prev;
        const updated = new Set(prev);
        if (status === 'ready') updated.add(currentKey);
        else updated.delete(currentKey);
        return updated;
      });
    },
    [currentKey],
  );

  const act = useMutation({
    mutationFn: (action: ReviewWorkAction) => actReviewItem(projectId, item.id, action),
    onSuccess: (row) => {
      retry.current = null;
      setDraft(null);
      setMark(undefined);
      setReceipt(row.metadata.work?.events.at(-1));
      qc.setQueryData([...qk.project.reviewItemsScope(projectId), 'item', item.id], row);
    },
    onSettled: () => invalidateReviewInbox(qc, projectId),
  });
  const submit = async (verdict: ReviewWorkAction['verdict']) => {
    if (!latest || busy.current || (draft && draft.revision !== revision)) return;
    const body = {
      revision,
      verdict,
      feedback: draft?.feedback.trim(),
      anchor: draft ? submittedAnchor(draft.anchor) : undefined,
    };
    const payload = JSON.stringify(body);
    if (payload !== retry.current?.payload) retry.current = { payload, key: crypto.randomUUID() };
    busy.current = true;
    try {
      await act.mutateAsync({ ...body, key: retry.current.key });
    } catch {
      // Keep the note and the same request key when retrying an unknown outcome.
    } finally {
      busy.current = false;
    }
  };
  const start = (mode: Mode) => {
    const media = activePreview.current?.querySelector('audio,video') as HTMLMediaElement | null;
    media?.pause();
    const selection = window.getSelection();
    const quote =
      selection && activePreview.current?.contains(selection.anchorNode)
        ? selection.toString().trim().slice(0, 200)
        : '';
    const anchor: ApiReviewAnchor = { path: file.path };
    if (media) anchor.ms = Math.round(media.currentTime * 1000);
    if (quote) anchor.location = quote;
    setDraft({ mode, revision, anchor, feedback: '' });
    setMark(undefined);
    setReceipt(undefined);
    act.reset();
  };
  const show = (number: number, anchor?: ApiReviewAnchor) => {
    setRevision(number);
    setPath(anchor?.path ?? file?.path);
    setMark(anchor);
    setExpanded(false);
    setCompare(false);
    preview.current?.scrollIntoView?.({ block: 'nearest' });
    preview.current?.focus({ preventScroll: true });
  };
  const activeDraft =
    draft && draft.revision === revision && draft.anchor.path === file?.path ? draft : null;
  const kind = file && getFileCategory(file.path);
  const pending =
    (item.status === 'needs_you' || item.status === 'waiting') &&
    (receipt?.revision !== revision || !['approve', 'reject', 'changes'].includes(receipt.kind));
  const canAct = latest && pending && work.can_act;
  const feedbackAllowed = activeDraft && canAct;
  const canTakeOver = latest && pending && work.can_takeover && receipt?.kind !== 'takeover';
  const actionEvent = work.events.find((e) => e.id === receipt?.id) ?? receipt;
  if (!file) return <p role="alert">{t('unavailable')}</p>;
  return (
    <div className="@container space-y-6" data-testid="work-review">
      <div className="space-y-3" ref={preview} tabIndex={-1}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium tabular-nums">
            {t('version', { number: revision })}
          </span>
          {reviewer && (
            <span className="text-muted-foreground min-w-0 truncate text-xs" title={reviewer}>
              {t('reviewer')} · {reviewer}
            </span>
          )}
          {earlier && (
            <Button variant="outline" aria-pressed={compare} onClick={() => setCompare(!compare)}>
              {compare ? t('hideComparison') : t('compare')}
            </Button>
          )}
          <div className="ms-auto flex min-w-0 items-center gap-1">
            {files.length > 1 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" className="min-w-0" title={file.path}>
                    <span className="truncate">{file.path}</span>
                    <CaretDownIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {files.map((candidate) => (
                    <DropdownMenuItem
                      key={candidate.path}
                      onSelect={() => show(revision, { path: candidate.path })}
                    >
                      <span className="wrap-anywhere">{candidate.path}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <span className="text-muted-foreground truncate text-sm" title={file.path}>
                {file.path}
              </span>
            )}
            {kind !== 'video' && kind !== 'audio' && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('expand')}
                onClick={() => setExpanded(true)}
              >
                <ArrowsOutIcon />
              </Button>
            )}
          </div>
        </div>
        {requested?.feedback && (
          <div className="border-border space-y-1 border-s-2 ps-3 text-sm" data-testid="prior-feedback">
            <Button
              variant="link"
              className="h-auto max-w-full text-start whitespace-normal wrap-anywhere"
              onClick={() => show(requested.revision, requested.anchor)}
            >
              {t('version', { number: requested.revision })}
              {requestedPlace && ' · ' + requestedPlace}
            </Button>
            <blockquote className="whitespace-pre-wrap wrap-anywhere">{requested.feedback}</blockquote>
          </div>
        )}
        {latest && item.detail.note && (
          <p className="text-sm whitespace-pre-wrap wrap-anywhere">{item.detail.note}</p>
        )}
        <div className={cn('grid min-w-0 gap-4', compare && '@2xl:grid-cols-2')}>
          {compare && (
            <div className="min-w-0 space-y-2">
              <p className="text-muted-foreground text-sm">
                {t('version', { number: revision - 1 })}
              </p>
              {before ? <WorkPreview projectId={projectId} file={before} /> : <p>{t('newFile')}</p>}
            </div>
          )}
          <div ref={activePreview} key={currentKey} className="min-w-0 space-y-2">
            {compare && <p className="text-sm">{t('version', { number: revision })}</p>}
            <WorkPreview
              file={file}
              projectId={projectId}
              onStatus={onStatus}
              anchor={activeDraft?.anchor ?? mark}
              onMark={
                feedbackAllowed
                  ? (anchor) =>
                      setDraft((prev) =>
                        prev && prev.anchor.path === anchor.path && prev.revision === revision
                          ? { ...prev, anchor }
                          : prev,
                      )
                  : undefined
              }
            />
          </div>
        </div>
        {next && <p className="text-sm text-pretty wrap-anywhere">{next}</p>}
        {latest && item.status === 'waiting' && (
          <p className="text-muted-foreground text-sm">
            {work.events.some((event) => event.revision === revision && event.kind === 'changes')
              ? t('waitingForChanges')
              : t('waitingForReviewer')}
          </p>
        )}
        {expanded && (
          <ChangeOutputPreview
            projectId={projectId}
            headRef={file.ref}
            paths={[file.path]}
            index={0}
            onIndexChange={() => {}}
            onClose={() => setExpanded(false)}
          />
        )}
      </div>
      <div className="space-y-3" aria-busy={act.isPending}>
        {!latest && (
          <Button variant="outline" onClick={() => show(work.revision)}>
            {t('latest', { number: work.revision })}
          </Button>
        )}
        {draft && !activeDraft && (
          <Button variant="outline" onClick={() => show(draft.revision, draft.anchor)}>
            {t('draft')}
          </Button>
        )}
        {activeDraft && (
          <FeedbackEditor
            activeDraft={activeDraft}
            setDraft={setDraft}
            saving={act.isPending}
            feedbackAllowed={!!feedbackAllowed}
            onSend={() => void submit(activeDraft.mode)}
            onCancel={() => {
              setDraft(null);
              act.reset();
            }}
          />
        )}
        {!draft && canAct && (
          <>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t('more')}
                    disabled={act.isPending}
                  >
                    <DotsThreeIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => start('comment')}>
                    {t('mode.comment')}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => start('reject')}>
                    {t('mode.reject')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="ghost" disabled={act.isPending} onClick={() => start('ask')}>
                {t('mode.ask')}
              </Button>
              <Button variant="outline" disabled={act.isPending} onClick={() => start('changes')}>
                {t('mode.changes')}
              </Button>
              <Button disabled={act.isPending || !inspected} onClick={() => void submit('approve')}>
                {t('approve', { number: revision })}
              </Button>
            </div>
            {!inspected && files.length > 1 && (
              <p className="text-muted-foreground text-end text-sm">{t('allFiles')}</p>
            )}
          </>
        )}
        {!draft && canTakeOver && (
          <Button
            variant="outline"
            disabled={act.isPending}
            onClick={() => void submit('takeover')}
          >
            {t('takeover')}
          </Button>
        )}
        {act.isError && (
          <p role="alert" className="text-destructive text-sm">
            {t('failed')}
          </p>
        )}
        <p role="status" className="text-muted-foreground text-sm empty:hidden">
          {act.isPending
            ? t('saving')
            : actionEvent && actionEvent.revision === revision && t(`receipt.${actionEvent.kind}`)}
        </p>
      </div>
      <History
        work={work}
        agent={item.agent}
        onOpen={(event) => show(event.revision, event.anchor)}
      />
    </div>
  );
}
