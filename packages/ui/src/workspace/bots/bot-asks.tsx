'use client';

import type { SessionAsk } from '@kortix/sdk';
import { useAnswerSessionAsk, useSessionNeedsYou, type UseSessionResult } from '@kortix/sdk/react';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from '../../i18n';
import type { PermissionRequest, QuestionRequest } from '../../internal/session-types';
import { cn } from '../../lib/utils';
import { errorToast } from '../../primitives/toast';
import { useSteerSession } from '../../session/agents/steer-session';
import { NeedsInputStatus } from '../../session/prompts/needs-input-status';
import { QuestionPrompt, type QuestionAction, type QuestionPromptHandle } from '../../session/prompts/question-prompt';
import { SessionAccessPrompt } from '../../session/prompts/session-access-prompt';
import { SessionApprovalPrompt } from '../../session/prompts/session-approval-prompt';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';

/** How long an answered question fades before it leaves the transcript (the session page's value). */
const QUESTION_FADE_MS = 320;

/**
 * What the Bot waits on the person for, shared by the transcript (where the
 * card sits) and the composer (which locks to it). The same model as the
 * session page: the ask is the last item of the conversation, where the reply
 * it waits for would land, and the composer below stays a plain field that
 * asks the Bot about it.
 *
 * The same asks as the session page shows for this session: the runtime's
 * live questions and permissions, and the parked asks of the asks API
 * (`useSessionNeedsYou`), which include those of the Bot's background tasks
 * and colleague-access asks. A parked ask is decided through the asks API.
 */
export interface BotAsk {
  /** The question on screen: the first open one, or the one just answered while it fades. */
  question: QuestionRequest | null;
  /** The question can still be answered (it is in the live or the parked list). */
  questionLive: boolean;
  questionRef: RefObject<QuestionPromptHandle | null>;
  /** The composer's send label for a multi-step question, or null. */
  actionLabel: string | null;
  canAct: boolean;
  onActionChange: (action: QuestionAction, canAct: boolean) => void;
  /** A connector approval is on screen. */
  approvalShown: boolean;
  setApprovalShown: (shown: boolean) => void;
  /** A colleague-access ask is on screen. */
  accessShown: boolean;
  setAccessShown: (shown: boolean) => void;
  /** Live permissions, then parked ones. */
  permissions: PermissionRequest[];
  /** The parked colleague-access asks. */
  accessAsks: SessionAsk[];
  /** The asks API id of a parked question or permission, by its request id; undefined for a live one. */
  parkedAskId: (requestId: string) => string | undefined;
  /** Hide a question this view answered or dismissed, while a source still lists it. */
  settleQuestion: (requestId: string) => void;
  /** The clarification the composer just handed to the question, so a failed send can give it back. */
  noteClarification: (text: string) => void;
  /** Give the last clarification back to the composer. */
  restoreClarification: () => void;
  /** Anything the Bot waits on is on screen. */
  waiting: boolean;
}

export function useBotAsk(session: UseSessionResult, options?: { onRestoreDraft?: (text: string) => void }): BotAsk {
  const tQuestion = useTranslations('questionPrompt');
  const { projectId, sessionId } = session;
  const parked = useSessionNeedsYou(projectId, sessionId, { enabled: Boolean(projectId && sessionId) }).asks;
  // A question answered or dismissed here stays hidden: the live list and the asks poll both lag the answer.
  const [settled, setSettled] = useState<ReadonlySet<string>>(() => new Set());
  const settleQuestion = useCallback((requestId: string) => setSettled((set) => new Set(set).add(requestId)), []);
  const liveQuestionIds = useMemo(() => new Set(session.questions.map((q) => q.id)), [session.questions]);
  const livePermissionIds = useMemo(() => new Set(session.permissions.map((p) => p.id)), [session.permissions]);
  const parkedIdByRequest = useMemo(
    () => new Map(parked.filter((ask) => ask.kind === 'question' || ask.kind === 'permission').map((ask) => [ask.request_id, ask.id])),
    [parked],
  );
  const questions = useMemo(() => {
    const parkedQuestions = parked
      .filter((ask) => ask.kind === 'question' && ask.question && !liveQuestionIds.has(ask.request_id))
      .map((ask): QuestionRequest => ({ id: ask.request_id, sessionID: sessionId, questions: ask.question!.questions as QuestionRequest['questions'] }));
    return [...(session.questions as QuestionRequest[]), ...parkedQuestions].filter((q) => !settled.has(q.id));
  }, [session.questions, parked, liveQuestionIds, sessionId, settled]);
  const permissions = useMemo(() => {
    const parkedPermissions = parked
      .filter((ask) => ask.kind === 'permission' && ask.permission && !livePermissionIds.has(ask.request_id))
      .map((ask): PermissionRequest => ({
        id: ask.request_id,
        sessionID: session.runtimeSessionId ?? sessionId,
        permission: ask.permission!.permission,
        patterns: ask.permission!.patterns,
        metadata: ask.permission!.args && typeof ask.permission!.args === 'object' ? (ask.permission!.args as Record<string, unknown>) : {},
        always: ['*'],
      }));
    return parkedPermissions.length ? [...(session.permissions as PermissionRequest[]), ...parkedPermissions] : (session.permissions as PermissionRequest[]);
  }, [session.permissions, session.runtimeSessionId, parked, livePermissionIds, sessionId]);
  const accessAsks = useMemo(() => parked.filter((ask) => ask.kind === 'access'), [parked]);
  const parkedAskId = useCallback(
    (requestId: string) => (liveQuestionIds.has(requestId) || livePermissionIds.has(requestId) ? undefined : parkedIdByRequest.get(requestId)),
    [liveQuestionIds, livePermissionIds, parkedIdByRequest],
  );
  const clarification = useRef<string | null>(null);
  const onRestoreDraft = options?.onRestoreDraft;
  const noteClarification = useCallback((text: string) => {
    clarification.current = text;
  }, []);
  const restoreClarification = useCallback(() => {
    const text = clarification.current;
    clarification.current = null;
    if (text) onRestoreDraft?.(text);
  }, [onRestoreDraft]);
  const live = questions[0] ?? null;
  const questionRef = useRef<QuestionPromptHandle | null>(null);
  const [action, setAction] = useState<{ label: string | null; canAct: boolean }>({ label: null, canAct: true });
  const onActionChange = useCallback(
    (next: QuestionAction, canAct: boolean) =>
      setAction({
        label: next === 'next' ? tQuestion('nextQuestion') : next === 'submit' ? tQuestion('submitAnswers') : null,
        canAct,
      }),
    [tQuestion],
  );
  // An answered question stays for its fade, then leaves.
  const [shown, setShown] = useState<QuestionRequest | null>(live);
  useEffect(() => {
    if (live) {
      setShown(live);
      return;
    }
    const timer = setTimeout(() => setShown(null), QUESTION_FADE_MS);
    return () => clearTimeout(timer);
  }, [live]);
  const [approvalShown, setApprovalShown] = useState(false);
  const [accessShown, setAccessShown] = useState(false);
  const question = live ?? shown;
  return {
    question,
    questionLive: !!live && question?.id === live.id,
    questionRef,
    actionLabel: action.label,
    canAct: action.canAct,
    onActionChange,
    approvalShown,
    setApprovalShown,
    accessShown,
    setAccessShown,
    permissions,
    accessAsks,
    parkedAskId,
    settleQuestion,
    noteClarification,
    restoreClarification,
    waiting: !!live || approvalShown || accessShown || permissions.length > 0,
  };
}

/**
 * The asks at the end of the Bot's conversation: its question, a connector
 * approval, a colleague-access ask and a permission, each under the "needs
 * you" status line, laid out as on the session page. A live ask is answered
 * through the runtime; a parked one through the asks API.
 */
export function BotAsks({ session, ask }: { session: UseSessionResult; ask: BotAsk }) {
  const t = useTranslations('botPage');
  const { projectId, sessionId, runtimeSessionId, answerQuestion, rejectQuestion, answerPermission, cancel } = session;
  const steer = useSteerSession(projectId);
  const answerParked = useAnswerSessionAsk(projectId);
  const { question, questionLive, parkedAskId, settleQuestion, restoreClarification, permissions, accessAsks, setAccessShown } = ask;
  // A dismissal that failed remounts its card, answerable again.
  const [retries, setRetries] = useState<Record<string, number>>({});
  const dismissFailed = useCallback(
    (requestId: string, error: unknown) => {
      errorToast(t('chat.dismissFailed'), { description: error instanceof Error ? error.message : undefined });
      setRetries((counts) => ({ ...counts, [requestId]: (counts[requestId] ?? 0) + 1 }));
    },
    [t],
  );
  const onReply = useCallback(
    async (requestId: string, answers: string[][]) => {
      const askId = parkedAskId(requestId);
      if (askId) await answerParked.mutateAsync({ askId, answer: { answers } });
      else await answerQuestion(requestId, answers);
      settleQuestion(requestId);
    },
    [parkedAskId, answerParked, answerQuestion, settleQuestion],
  );
  const onReject = useCallback(
    (requestId: string) => {
      const askId = parkedAskId(requestId);
      // Dismissing a parked question closes it; nothing runs, so nothing is stopped.
      const reject = askId ? answerParked.mutateAsync({ askId, answer: { dismiss: true } }) : rejectQuestion(requestId);
      void reject.then(
        () => {
          settleQuestion(requestId);
          // Dismissing a live question ends the turn it holds, as on the session page; only once the runtime took it.
          if (!askId) void cancel();
        },
        (error: unknown) => dismissFailed(requestId, error),
      );
    },
    [parkedAskId, answerParked, rejectQuestion, settleQuestion, cancel, dismissFailed],
  );
  const onDiscuss = useCallback(
    async (text: string) => {
      try {
        return await steer.mutateAsync({ sessionId, text });
      } catch (error) {
        // The composer cleared the field on send: the text goes back to it.
        restoreClarification();
        throw error;
      }
    },
    [steer, sessionId, restoreClarification],
  );
  const onPermission = useCallback(
    async (requestId: string, reply: 'once' | 'always' | 'reject') => {
      const askId = parkedAskId(requestId);
      if (askId) await answerParked.mutateAsync({ askId, answer: { reply } });
      else await answerPermission(requestId, reply);
    },
    [parkedAskId, answerParked, answerPermission],
  );
  // Fade in on the next frame, out while the answered card waits to leave.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!questionLive) {
      setVisible(false);
      return;
    }
    const frame = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(frame);
  }, [questionLive, question?.id]);

  return (
    <>
      {question ? (
        <div
          className={cn(
            'duration-normal w-full transition-[opacity,transform] ease-out motion-reduce:transition-none',
            visible ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-1 opacity-0',
          )}
        >
          <NeedsInputStatus />
          <QuestionPrompt
            key={`${question.id}:${retries[question.id] ?? 0}`}
            ref={ask.questionRef}
            request={question}
            onReply={onReply}
            onReject={onReject}
            onDiscuss={onDiscuss}
            onActionChange={ask.onActionChange}
          />
        </div>
      ) : null}
      {/* The approval card stays mounted to report when it has an ask; its status line and frame show only then. */}
      <div className={cn('w-full', !ask.approvalShown && 'hidden')}>
        {ask.approvalShown ? <NeedsInputStatus ask="approval" /> : null}
        <div className={cn(ask.approvalShown && 'bg-background rounded-lg border')}>
          <SessionApprovalPrompt onDockedChange={ask.setApprovalShown} />
        </div>
      </div>
      <div className="w-full empty:hidden">
        <SessionAccessPrompt projectId={projectId} asks={accessAsks} onDockedChange={setAccessShown} />
      </div>
      {/* A parked permission needs no runtime: it is decided through the asks API. */}
      {permissions.length > 0 ? (
        <div className="w-full empty:hidden">
          <SessionPermissionPrompt
            sessionId={runtimeSessionId ?? sessionId}
            permissions={permissions}
            onReply={onPermission}
            sessionControls={!!runtimeSessionId}
          />
        </div>
      ) : null}
    </>
  );
}
