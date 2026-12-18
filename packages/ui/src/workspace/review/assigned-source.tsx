'use client';

import {
  closeChangeRequest, mergeChangeRequest, replyToChangeRequest, requestChangesOnChangeRequest,
  resolveApproval, REVIEW_CONTROL_ACTIONS, reviewVerdictAllowed, setChangeRequestRisk,
  type ReviewInboxItem, type ReviewVerdict, type SessionAskAnswer,
} from '@kortix/sdk';
import { useAnswerSessionAsk, useSessionAsks } from '@kortix/sdk/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { invalidateAfterChangeRequestWrite, useReviewedRevision } from '../../files/project/hooks/use-change-requests';
import { useTranslations } from '../../i18n';
import { useProjectCans } from '../../internal/lib/use-project-can';
import type { QuestionRequest } from '../../internal/session-types';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Skeleton } from '../../primitives/skeleton';
import { errorToast } from '../../primitives/toast';
import { QuestionPrompt } from '../../session/prompts/question-prompt';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';
import { ApprovalDecisionPane, reviewApprovalAsker, reviewApprovalDetails } from './approval-modal';
import { useReviewItemById } from './hooks/use-review-items';
import { mapApiReviewItem, statusToVerdict } from './map';
import { ReviewDetail } from './review-detail';

export function AssignedAsk({ item, onResolved }: { item: ReviewInboxItem; onResolved: () => void }) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const asks = useSessionAsks(item.project_id, { enabled: item.status === 'needs_you' });
  const answer = useAnswerSessionAsk(item.project_id);
  // A parked request may disappear before the inbox refreshes. Never substitute another card.
  const ask = asks.data?.asks.find((candidate) =>
    candidate.kind === item.kind && candidate.request_id === item.main_visual.request_id &&
    candidate.session_id === item.origin_session_id);
  if (asks.isLoading || answer.isPending) return <Skeleton className="h-32 w-full" />;
  if (item.status !== 'needs_you') return <p className="p-6 text-sm">{item.ask}</p>;
  if (!ask || asks.isError) return <ErrorState title={t('stale')} action={<Button variant="outline" onClick={() => void asks.refetch()}>{t('retry')}</Button>} />;
  function send(input: SessionAskAnswer) {
    if (!ask || answer.isPending) return;
    answer.mutate({ askId: ask.id, answer: input }, { onSuccess: onResolved, onError: (error) => errorToast(error.message) });
  }
  return (
    <div className="mx-auto w-full max-w-3xl p-6">
      {ask.kind === 'question' && ask.question && (
        <QuestionPrompt
          key={ask.id}
          request={{ id: ask.request_id, sessionID: ask.session_id, questions: ask.question.questions as QuestionRequest['questions'] }}
          onReply={(_id, answers) => send({ answers })}
          onReject={() => send({ dismiss: true })}
        />
      )}
      {ask.kind === 'permission' && ask.permission && (
        <SessionPermissionPrompt
          sessionId={ask.session_id}
          permissions={[{
            id: ask.request_id,
            sessionID: ask.session_id,
            permission: ask.permission.permission,
            patterns: ask.permission.patterns,
            metadata: ask.permission.args && typeof ask.permission.args === 'object' ? ask.permission.args as Record<string, unknown> : {},
            always: ['*'],
          }]}
          sessionControls={false}
          onReply={async (_id, reply) => send({ reply })}
        />
      )}
    </div>
  );
}

interface SourceProps {
  projectId: string;
  projectName: string;
  sourceId: string;
  row?: ReviewInboxItem;
  viewMenu: ReactNode;
  lead: ReactNode;
  onResolved: () => void;
  onOpenSession: (id: string) => void;
  previous?: () => void;
  next?: () => void;
}

/** Fetch one source detail. CR diffs, connector parameters and the final decision stay with their owners. */
export function AssignedSource({ projectId, projectName, sourceId, row, viewMenu, lead, onResolved, onOpenSession, previous, next }: SourceProps) {
  const t = useTranslations('hardcodedUi.assignedReview');
  const qc = useQueryClient();
  const cans = useProjectCans(projectId, REVIEW_CONTROL_ACTIONS);
  const source = useReviewItemById(projectId, sourceId, true);
  const reviewed = useReviewedRevision();
  const item = source.data ? mapApiReviewItem(source.data, projectName) : undefined;
  const change = item?.kind === 'change' ? item.detail.crId : undefined;
  const mutation = useMutation({
    mutationFn: async ({ verdict, feedback }: { verdict: ReviewVerdict; feedback?: string }) => {
      if (!item || !reviewVerdictAllowed(item, verdict, cans)) throw new Error(t('stale'));
      if (change) {
        if (verdict === 'approve') {
          return mergeChangeRequest(projectId, change, {
            expected_revision: reviewed(change),
            expected_head_sha: row?.main_visual.head,
            expected_base_sha: row?.main_visual.base,
          });
        }
        if (verdict === 'reject' || verdict === 'dismiss') return closeChangeRequest(projectId, change);
        if (verdict === 'changes' && feedback) return requestChangesOnChangeRequest(projectId, change, feedback);
      }
      if (item.kind === 'approval' && sourceId.startsWith('call:') && (verdict === 'approve' || verdict === 'reject')) {
        return resolveApproval(projectId, sourceId.slice(5), verdict === 'approve' ? 'approve' : 'deny', { note: feedback });
      }
      throw new Error(t('stale'));
    },
    onError: (error) => {
      errorToast(error.message);
      void source.refetch();
    },
    onSuccess: () => {
      if (change) invalidateAfterChangeRequestWrite(qc, projectId);
      onResolved();
    },
  });
  if (source.isLoading) return <Skeleton className="h-32 w-full" />;
  if (!item || source.isError) return <ErrorState title={t('unavailable')} action={<Button variant="outline" onClick={() => void source.refetch()}>{t('retry')}</Button>} />;
  const actionable = (!row || row.status === 'needs_you') && item.status === 'needs_you';
  if (item.kind === 'approval') {
    const details = reviewApprovalDetails(item);
    const call = item.detail.actions?.[0];
    if (!details) return <ErrorState title={t('unavailable')} />;
    return (
      <div className="p-6">
        <ApprovalDecisionPane
          details={details}
          previewAuthorized={call?.previewAuthorized !== false}
          resolvers={call?.resolvers}
          {...reviewApprovalAsker(item, {})}
          busyDecision={mutation.isPending ? mutation.variables.verdict === 'approve' ? 'approve' : 'deny' : null}
          onDecision={actionable && reviewVerdictAllowed(item, 'approve', cans)
            ? (decision, feedback) => mutation.mutate({ verdict: decision === 'approve' ? 'approve' : 'reject', feedback })
            : undefined}
          onOpenSession={item.sessionId ? () => onOpenSession(item.sessionId!) : undefined}
        />
      </div>
    );
  }
  if (item.kind !== 'change' || !change) return <ErrorState title={t('unavailable')} />;
  return (
    <ReviewDetail
      item={item}
      onBack={onResolved}
      onResolved={() => {}}
      onPrev={previous}
      onNext={next}
      closable={false}
      viewMenu={viewMenu}
      lead={lead}
      actions={{
        connected: true,
        openSession: onOpenSession,
        pendingId: mutation.isPending ? item.id : null,
        allows: (record, verdict) => actionable && !mutation.isPending && reviewVerdictAllowed(record, verdict, cans),
        resolve: (_id, status, _toast, feedback) => {
          const verdict = statusToVerdict(status);
          if (verdict && !mutation.isPending) mutation.mutate({ verdict, feedback });
        },
        decideAction: () => {},
        reply: async (_, input) => {
          const result = await replyToChangeRequest(projectId, change, input);
          void source.refetch();
          return result;
        },
        setRisk: async (_, level) => {
          await setChangeRequestRisk(projectId, change, { level });
          invalidateAfterChangeRequestWrite(qc, projectId);
          void source.refetch();
        },
      }}
    />
  );
}
