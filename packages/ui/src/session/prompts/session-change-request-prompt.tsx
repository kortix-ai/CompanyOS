'use client';

/**
 * "Approve this change?", docked on the chat input: the change requests this
 * session opened that still wait on a person, one at a time.
 *
 * It fills the composer's tray (`inputSlot`), so it stays in view wherever the
 * transcript is scrolled. The transcript keeps its own card as the record of
 * the turn; this one is the ask, and it leaves once the request is merged or
 * dismissed, here or anywhere else. The chat input under it stays free.
 *
 * Merge, Ask for changes (a note to this session's agent) and Dismiss show
 * only to a person the API lets use them. A high-risk change opens its diff
 * instead of merging from here, and one with conflicts offers to resolve them.
 */

import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  GitPullRequestIcon,
} from '@phosphor-icons/react';
import type { ChangeRequest } from '@kortix/sdk';
import { createContext, useContext, useId, useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { Textarea } from '../../primitives/textarea';
import { errorToast, successToast, type ToastAction } from '../../primitives/toast';
import { RiskBadge } from '../../files/project/components/risk-badge';
import { useRequestChangesOnChangeRequest } from '../../files/project/hooks/use-change-requests';
import { useUndoMerge, type MergeTarget } from '../../files/project/merge-feedback';
import { riskReasonLines } from '../../files/project/risk-copy';
import { useChangeRequestDecision } from '../outcomes/use-change-request-decision';
import { NEEDS_INPUT_PRIMARY_BUTTON } from './needs-input-status';

const UndoMergeContext = createContext<((target: MergeTarget) => ToastAction) | null>(null);

/**
 * Holds the Undo merge confirm above the docked card: the card unmounts when
 * its request merges, and the toast's Undo opens the confirm after that.
 */
export function UndoMergeHost({ children }: { children: ReactNode }) {
  const undo = useUndoMerge();
  return (
    <UndoMergeContext.Provider value={undo.undoAction}>
      {children}
      {undo.confirm}
    </UndoMergeContext.Provider>
  );
}

export function SessionChangeRequestPrompt({
  projectId,
  requests,
  onOpen,
}: {
  projectId: string;
  /** The session's `changeRequestsAwaitingPerson`: never empty while this is mounted. */
  requests: readonly ChangeRequest[];
  /** Opens a request's full diff over the session. */
  onOpen: (crId: string) => void;
}) {
  const t = useTranslations('sessionUi.changeRequest');
  const tCommon = useTranslations('common');
  const [currentId, setCurrentId] = useState(requests[0]?.cr_id);
  const [collapsed, setCollapsed] = useState(false);
  const panelId = useId();

  // The card stays on the request it shows when a newer one arrives: Merge must
  // never move to another request under the cursor. Only a settled one gives way.
  const index = Math.max(0, requests.findIndex((cr) => cr.cr_id === currentId));
  const current = requests[index];
  if (current && current.cr_id !== currentId) setCurrentId(current.cr_id);
  if (!current) return null;
  const total = requests.length;

  return (
    <section
      aria-label={t('approveAsk')}
      data-testid="session-change-request-prompt"
      data-cr-id={current.cr_id}
      className="w-full"
    >
      <div className="flex w-full items-center gap-2 px-3 py-1 pr-1.5">
        <button
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          aria-expanded={!collapsed}
          aria-controls={panelId}
          className="text-muted-foreground hover:text-foreground flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-xs transition-colors"
        >
          <GitPullRequestIcon className="text-kortix-orange size-3.5 shrink-0" />
          {total > 1 ? (
            <span className="shrink-0 tabular-nums">
              {index + 1} / {total} <span aria-hidden="true">·</span>
            </span>
          ) : null}
          <span className={cn('min-w-0 truncate', collapsed && 'text-foreground')}>
            {collapsed ? current.title : t('approveAsk')}
          </span>
          <CaretDownIcon
            className={cn(
              'duration-normal size-3 shrink-0 transition-transform ease-out motion-reduce:transition-none',
              collapsed && '-rotate-90',
            )}
          />
        </button>
        {total > 1 && !collapsed ? (
          <div className="flex shrink-0 items-center">
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={index === 0}
              aria-label={tCommon('back')}
              onClick={() => setCurrentId(requests[index - 1].cr_id)}
            >
              <CaretLeftIcon />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              disabled={index === total - 1}
              aria-label={tCommon('next')}
              onClick={() => setCurrentId(requests[index + 1].cr_id)}
            >
              <CaretRightIcon />
            </Button>
          </div>
        ) : null}
      </div>
      <div id={panelId} hidden={collapsed}>
        <ChangeRequestAsk
          key={current.cr_id}
          projectId={projectId}
          request={current}
          onOpen={() => onOpen(current.cr_id)}
        />
      </div>
    </section>
  );
}

/** The agent's one-sentence report (`kortix cr open --summary`), when it gave one. */
function reportedSummary(cr: ChangeRequest): string | null {
  const outcome = cr.metadata?.outcome as { summary?: unknown } | null | undefined;
  return typeof outcome?.summary === 'string' && outcome.summary.trim() ? outcome.summary.trim() : null;
}

function ChangeRequestAsk({
  projectId,
  request,
  onOpen,
}: {
  projectId: string;
  request: ChangeRequest;
  onOpen: () => void;
}) {
  const t = useTranslations('sessionUi.changeRequest');
  const tReview = useTranslations('hardcodedUi.reviewV2');
  const tDeck = useTranslations('hardcodedUi.reviewDeck');
  const tOutcome = useTranslations('hardcodedUi.reviewOutcome');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tCommon = useTranslations('common');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const undoAction = useContext(UndoMergeContext);
  if (!undoAction) throw new Error('SessionChangeRequestPrompt needs an UndoMergeHost above it');
  const { cr, open, diff, preview, conflicts, risk, controls, merging, busy, onMerge, onClose, onResolve } =
    useChangeRequestDecision({ projectId, crId: request.cr_id, undoAction });
  const requestChanges = useRequestChangesOnChangeRequest();
  const [note, setNote] = useState<string | null>(null);
  const noteId = useId();

  const shown = cr ?? request;
  const hasConflicts = conflicts.length > 0;
  // Settled here or elsewhere: the list drops it on its next read.
  const locked = busy || requestChanges.isPending || (cr !== null && !open);
  const summary = reportedSummary(shown);
  const facts = [
    t('number', { number: shown.number }),
    diff ? t('files', { count: diff.files_changed }) : null,
    hasConflicts ? t('conflicts', { count: conflicts.length }) : null,
  ].filter(Boolean);

  const sendNote = () => {
    const feedback = note?.trim();
    if (!feedback) return;
    requestChanges.mutate(
      { crId: shown.cr_id, feedback },
      {
        onSuccess: () => {
          setNote(null);
          successToast(tI18nComplete.raw('text99764404a562'));
        },
        onError: (error) => errorToast(error.message),
      },
    );
  };

  return (
    <div aria-busy={locked || undefined} className="flex flex-col">
      <div className="flex min-w-0 flex-col gap-0.5 px-3 pb-2">
        <button
          type="button"
          onClick={onOpen}
          className="text-foreground line-clamp-2 cursor-pointer text-left text-sm font-medium text-pretty hover:underline"
        >
          {shown.title}
        </button>
        {summary && summary !== shown.title ? (
          <p className="text-muted-foreground line-clamp-2 text-sm text-pretty">{summary}</p>
        ) : null}
        <div className="text-muted-foreground mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
          <span>{facts.join(' · ')}</span>
          {diff ? (
            <span className="inline-flex gap-1.5">
              <span className="text-kortix-green">+{diff.additions}</span>
              <span className="text-kortix-red">−{diff.deletions}</span>
            </span>
          ) : null}
          {risk ? (
            <RiskBadge
              risk={risk.level}
              reason={riskReasonLines(risk, (key, values) => tRisk(key as never, values as never))[0]}
            />
          ) : null}
        </div>
      </div>

      {note !== null ? (
        <form
          className="flex flex-col gap-2 px-3 pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            sendNote();
          }}
        >
          <label htmlFor={noteId} className="sr-only">
            {tDeck('whatShouldChange')}
          </label>
          <Textarea
            id={noteId}
            autoFocus
            value={note}
            disabled={locked}
            placeholder={tDeck('whatShouldChange')}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setNote(null);
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) sendNote();
            }}
            className="bg-background min-h-16"
          />
          <div className="flex justify-end gap-1">
            <Button type="button" variant="ghost" disabled={locked} onClick={() => setNote(null)}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" className={NEEDS_INPUT_PRIMARY_BUTTON} disabled={locked || !note.trim()}>
              {tReview('composer.changes')}
            </Button>
          </div>
        </form>
      ) : controls.canMerge || controls.canClose ? (
        <div className="flex items-center gap-1 border-t px-2 py-2">
          {controls.canClose ? (
            <Button variant="ghost" disabled={locked} onClick={onClose}>
              {t('close')}
            </Button>
          ) : null}
          {controls.canRequestChanges ? (
            <Button variant="ghost" disabled={locked} onClick={() => setNote('')}>
              {tReview('composer.changes')}
            </Button>
          ) : null}
          {!controls.canMerge ? null : hasConflicts ? (
            <Button className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)} disabled={locked} onClick={onResolve}>
              {t('resolveConflict')}
            </Button>
          ) : risk?.level === 'high' ? (
            <Button className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)} disabled={locked} onClick={onOpen}>
              {tOutcome('review')}
            </Button>
          ) : (
            <Button
              className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)}
              disabled={locked || !preview?.can_merge}
              onClick={onMerge}
            >
              {merging ? t('merging') : t('merge')}
            </Button>
          )}
        </div>
      ) : controls.known ? (
        <p className="text-muted-foreground border-t px-3 py-2 text-xs">{t('waitingOnOthers')}</p>
      ) : null}
    </div>
  );
}
