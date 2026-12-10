'use client';

import type { UseSessionResult } from '@kortix/sdk/react';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslations } from '../../i18n';
import type { QuestionRequest } from '../../internal/session-types';
import { cn } from '../../lib/utils';
import { useSteerSession } from '../../session/agents/steer-session';
import { NeedsInputStatus } from '../../session/prompts/needs-input-status';
import { QuestionPrompt, type QuestionAction, type QuestionPromptHandle } from '../../session/prompts/question-prompt';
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
 */
export interface BotAsk {
  /** The question on screen: the live one, or the one just answered while it fades. */
  question: QuestionRequest | null;
  /** The question can still be answered (it is in the session's live list). */
  questionLive: boolean;
  questionRef: RefObject<QuestionPromptHandle | null>;
  /** The composer's send label for a multi-step question, or null. */
  actionLabel: string | null;
  canAct: boolean;
  onActionChange: (action: QuestionAction, canAct: boolean) => void;
  /** A connector approval is on screen. */
  approvalShown: boolean;
  setApprovalShown: (shown: boolean) => void;
  /** Anything the Bot waits on is on screen. */
  waiting: boolean;
}

export function useBotAsk(session: UseSessionResult): BotAsk {
  const tQuestion = useTranslations('questionPrompt');
  const live = session.questions[0] ?? null;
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
    waiting: !!live || approvalShown || session.permissions.length > 0,
  };
}

/**
 * The asks at the end of the Bot's conversation: its question, a connector
 * approval and a permission, each under the "needs you" status line, laid
 * out as on the session page.
 */
export function BotAsks({ session, ask }: { session: UseSessionResult; ask: BotAsk }) {
  const { projectId, sessionId, runtimeSessionId, permissions, answerQuestion, rejectQuestion, answerPermission, cancel } = session;
  const steer = useSteerSession(projectId);
  const { question, questionLive } = ask;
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
            key={question.id}
            ref={ask.questionRef}
            request={question}
            onReply={(requestId, answers) => answerQuestion(requestId, answers)}
            onReject={(requestId) => {
              // Dismissing a question ends the turn it holds, as on the session page.
              void rejectQuestion(requestId)
                .catch(() => undefined)
                .finally(() => void cancel());
            }}
            onDiscuss={(text) => steer.mutateAsync({ sessionId, text })}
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
      {runtimeSessionId ? (
        <div className="w-full empty:hidden">
          <SessionPermissionPrompt
            sessionId={runtimeSessionId}
            permissions={permissions}
            onReply={(requestId, reply) => answerPermission(requestId, reply)}
          />
        </div>
      ) : null}
    </>
  );
}
