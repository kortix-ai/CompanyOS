'use client';

import { getProject, type ApiReviewItem, REVIEW_CONTROL_ACTIONS, reviewVerdictAllowed } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { lazy, Suspense, useMemo, useRef, useState } from 'react';

import { ProjectFilesProvider } from '../../files/project/context';
import { useTranslations } from '../../i18n';
import { useProjectCans } from '../../internal/lib/use-project-can';
import { reviewItemLink, uiRoutes } from '../../lib/routes';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Hint } from '../../primitives/hint';
import { Modal, ModalContent, modalDismissesOnOutsideInteraction, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast, infoToast, successToast } from '../../primitives/toast';
import { UiLink, useUiRouter } from '../../providers/ui-provider';
import { ApprovalDecisionPane, reviewApprovalAsker, reviewApprovalDetails } from './approval-modal';
import { invalidateReviewInbox, useActReviewItem, useResolveReviewApproval, useReviewItemById } from '../../files/project/hooks/use-review-items';
import { mapApiReviewItem, statusToVerdict } from './map';
import { connectorCallId, isApprovalExpiredError } from './review-actions';
import type { ReviewActions } from './review-detail';
import type { ReviewItem } from './types';
import { WorkReview } from './work-review';

const ReviewDetail = lazy(() => import('./review-detail').then((m) => ({ default: m.ReviewDetail })));

/**
 * One review item over the page on screen: an output an agent submitted, a
 * connector approval, a decision. It is read, answered and closed here, and the
 * page under it stays where it was. `itemId` null: closed. A change request has
 * its own dialog (`ChangeRequestOverPage`).
 */
export function ReviewItemOverPage({
  projectId,
  itemId,
  onChange,
}: {
  projectId: string;
  /** The id Review uses: `<uuid>` or `call:<execution id>`. */
  itemId: string | null;
  onChange: (itemId: string | null) => void;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const tChange = useTranslations('sessionUi.changeRequest');
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  const { data: row, isError, refetch } = useReviewItemById(projectId, itemId, !!itemId);
  const [shownId, setShownId] = useState(itemId);
  // The closing dialog keeps its item while it fades.
  if (itemId && itemId !== shownId) setShownId(itemId);
  const reviewPath = uiRoutes().review?.(projectId);
  const close = () => onChange(null);
  const content = useRef<HTMLDivElement>(null);
  /** A note is typed and not sent: Escape and a click outside must not discard it. */
  const noteTyped = () =>
    [...(content.current?.querySelectorAll('textarea') ?? [])].some((field) => !field.readOnly && field.value.trim() !== '');
  return (
    <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
      <Modal open={!!itemId} onOpenChange={(open) => !open && close()}>
        <ModalContent
          ref={content}
          variant="base"
          onEscapeKeyDown={(event) => {
            if (hasOpenFloatingLayer()) return event.preventDefault();
            // The first Escape leaves the field; the next one closes.
            if (noteTyped() && document.activeElement?.matches('textarea, input') && content.current?.contains(document.activeElement)) {
              event.preventDefault();
              content.current.focus();
            }
          }}
          onInteractOutside={(event) => {
            if (noteTyped() || !modalDismissesOnOutsideInteraction(event.detail.originalEvent.target, true)) event.preventDefault();
          }}
          aria-describedby={undefined}
          data-testid="review-item-over-page"
          className="flex h-[94dvh] max-h-[94dvh] min-h-0 w-full flex-col gap-0 space-y-0 overflow-hidden p-0 lg:h-[90vh] lg:max-h-[90vh] lg:max-w-5xl"
          closeButtonChildren={
            shownId && reviewPath ? (
              <Hint label={tChange('openInReview')} side="bottom">
                <Button asChild variant="ghost" size="icon" className="text-muted-foreground hover:text-foreground">
                  <UiLink href={reviewItemLink(reviewPath, shownId)} data-no-panel="" aria-label={tChange('openInReview')}>
                    <ArrowSquareOutIcon />
                  </UiLink>
                </Button>
              </Hint>
            ) : null
          }
        >
          <ModalTitle className="sr-only">{row?.title ?? t('title')}</ModalTitle>
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
            {/* The dialog's buttons stand at the top right: a body with its own bar leaves them room, any other starts below. */}
            {row && drawsOwnBar(row) ? null : <div aria-hidden className="h-11 shrink-0" />}
            {row ? (
              <ReviewItemBody key={row.review_item_id} projectId={projectId} projectName={project.data?.name ?? ''} row={row} onClose={close} />
            ) : isError ? (
              <ErrorState
                size="sm"
                className="my-auto"
                title={t('notFound')}
                action={
                  <Button variant="outline" onClick={() => void refetch()}>
                    {t('retry')}
                  </Button>
                }
              />
            ) : (
              <div aria-busy className="mx-auto w-full max-w-5xl space-y-5 px-4 pt-6 sm:px-6">
                <Skeleton className="h-7 w-64" />
                <Skeleton className="aspect-video w-full rounded-lg" />
              </div>
            )}
          </div>
        </ModalContent>
      </Modal>
    </ProjectFilesProvider>
  );
}

/** Versioned work and a connector approval have no bar of their own. */
function drawsOwnBar(row: ApiReviewItem): boolean {
  return !row.metadata.work && !connectorCallId(row.review_item_id);
}

/** One item with the controls its kind takes. */
function ReviewItemBody({ projectId, projectName, row, onClose }: { projectId: string; projectName: string; row: ApiReviewItem; onClose: () => void }) {
  const item = useMemo(
    () =>
      mapApiReviewItem(
        row,
        projectName,
        row.origin_session_id && row.origin_session_title ? { [row.origin_session_id]: row.origin_session_title } : {},
      ),
    [row, projectName],
  );
  if (item.kind === 'output' && item.detail.work) {
    return <WorkReview projectId={projectId} item={item} work={item.detail.work} />;
  }
  return <PlainReviewItem projectId={projectId} item={item} sessionTitle={row.origin_session_title ?? null} onClose={onClose} />;
}

/** An approval, a decision or an output without versions: answered once, then the dialog closes. */
function PlainReviewItem({ projectId, item, sessionTitle, onClose }: { projectId: string; item: ReviewItem; sessionTitle: string | null; onClose: () => void }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const router = useUiRouter();
  const qc = useQueryClient();
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const act = useActReviewItem();
  const resolve = useResolveReviewApproval();
  const openSession = (sessionId: string) => {
    onClose();
    router.push(uiRoutes().session(projectId, sessionId));
  };

  const approval = reviewApprovalDetails(item);
  const executionId = connectorCallId(item.id);
  if (approval && executionId) {
    const call = item.kind === 'approval' ? item.detail.actions?.[0] : undefined;
    return (
      <div className="flex flex-1 items-start justify-center px-4 pt-2 pb-8 sm:px-6">
        <ApprovalDecisionPane
          details={approval}
          previewAuthorized={call?.previewAuthorized !== false}
          resolvers={call?.resolvers}
          agentName={reviewApprovalAsker(item).agentName}
          sessionTitle={sessionTitle}
          busyDecision={resolve.isPending ? (resolve.variables?.decision ?? null) : null}
          onDecision={
            reviewVerdictAllowed(item, 'approve', cans)
              ? (decision, note) =>
                  resolve.mutate(
                    { executionId, decision, note },
                    {
                      onSuccess: () => {
                        if (decision === 'approve') successToast(tI18nComplete.raw('text2b2b0a697042'));
                        else infoToast(tI18nComplete.raw('textda404deb110f'));
                        onClose();
                      },
                      onError: (error) => {
                        errorToast(isApprovalExpiredError(error) ? tHardcodedUi('approvalPage.expiredHint') : error.message);
                        void invalidateReviewInbox(qc, projectId);
                      },
                    },
                  )
              : undefined
          }
          onOpenSession={item.sessionId ? () => openSession(item.sessionId!) : undefined}
        />
      </div>
    );
  }

  const actions: ReviewActions = {
    connected: true,
    allows: (candidate, verdict) => reviewVerdictAllowed(candidate, verdict, cans),
    pendingId: act.isPending ? item.id : null,
    decideAction: () => {},
    openSession,
    resolve: (id, status, _toast, feedback) => {
      const verdict = statusToVerdict(status);
      if (!verdict) return;
      act.mutate(
        { id, verdict, feedback },
        { onSuccess: onClose, onError: (error) => errorToast(error.message) },
      );
    },
  };
  return (
    <Suspense fallback={<Skeleton className="m-6 h-40" />}>
      <ReviewDetail item={item} actions={actions} onBack={onClose} onResolved={() => {}} closable={false} stepper={false} overPage />
    </Suspense>
  );
}
