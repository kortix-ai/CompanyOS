'use client';

import type { UseSessionResult } from '@kortix/sdk/react';
import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useTranslations } from '../../i18n';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { errorToast } from '../../primitives/toast';
import { useSteerSession } from '../../session/agents/steer-session';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { promptFileParts } from '../../session/composer/uploaded-file-refs';
import { QuestionPrompt, type QuestionAction, type QuestionPromptHandle } from '../../session/prompts/question-prompt';
import { SessionApprovalPrompt } from '../../session/prompts/session-approval-prompt';
import { SessionPermissionPrompt } from '../../session/prompts/session-permission-prompt';

/** A message the composer handed over: its text, with mention refs appended. */
export interface BotOutgoing {
  text: string;
  /**
   * Set when files came with it: waits for the uploads, then posts the text
   * and the files. Rejects (after a toast) when an upload or the post failed.
   * Absent for a text-only message, which the host sends itself.
   */
  deliver?: () => Promise<void>;
}

/**
 * The Bot chat's composer: the session composer itself (`SessionChatInput`),
 * the same card, editor, attachment tiles, paste, drop, dictation and
 * send/stop control as the session page, with the session-only chrome off:
 * no agent, model or effort picker, no `/` commands, no context ring. The
 * attach button sits in the card's footer row (`underbarPlacement="inline"`),
 * so the card reads as one prompt-input: the text on top, attach on the left,
 * send on the right. The draft is kept per Bot session (`draftScope`).
 *
 * While the Bot waits on the person (a question, a permission or a connector
 * approval), the ask docks above the card the way the session page docks it,
 * and the person answers in place.
 *
 * Esc in the field stops a running turn. Text typed with nothing focused goes
 * to the field (the composer's own `useComposerFocus`).
 */
export function BotComposer({
  session,
  placeholder,
  onSend,
  onStop,
  prefill,
}: {
  session: UseSessionResult;
  placeholder: string;
  /** Draw the message in the chat and deliver it. Throw to give the draft back. */
  onSend: (outgoing: BotOutgoing) => void | Promise<void>;
  /** Set while a turn runs that this viewer may stop. */
  onStop?: () => void;
  /** A text to put in the field (an example the person picked); a new `id` replaces the draft once. */
  prefill?: { id: number; text: string } | null;
}) {
  const t = useTranslations('botPage');
  const tQuestion = useTranslations('questionPrompt');
  const { projectId, sessionId, runtimeSessionId } = session;
  // Files go out through the prompt route, the same path a sub-agent message takes:
  // the upload handles, then the words. It needs no runtime, so a file sent while
  // the Bot's computer starts is not held back.
  const steer = useSteerSession(projectId);

  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
      const message = appendMentionRefs(text.trim(), mentions);
      if (!files?.length) {
        await onSend({ text: message });
        attachments?.release();
        return;
      }
      await onSend({
        text: message,
        deliver: async () => {
          try {
            const parts = promptFileParts(files, attachments ? await attachments.whenReady() : []);
            await steer.mutateAsync({ sessionId, text: message, files: parts });
            attachments?.release();
          } catch (error) {
            errorToast(t('chat.sendFailed'), { description: error instanceof Error ? error.message : undefined });
            throw error;
          }
        },
      });
    },
    [onSend, steer, sessionId, t],
  );

  // The ask the Bot waits on, docked above the card as on the session page.
  const question = session.questions[0] ?? null;
  const questionRef = useRef<QuestionPromptHandle>(null);
  const [questionAction, setQuestionAction] = useState<{ label: string | null; canAct: boolean }>({ label: null, canAct: true });
  const onActionChange = useCallback(
    (action: QuestionAction, canAct: boolean) =>
      setQuestionAction({
        label: action === 'next' ? tQuestion('nextQuestion') : action === 'submit' ? tQuestion('submitAnswers') : null,
        canAct,
      }),
    [tQuestion],
  );
  const [approvalDocked, setApprovalDocked] = useState(false);
  const permissions = session.permissions;
  const { answerQuestion, rejectQuestion, answerPermission, cancel } = session;

  const inputSlot = (
    <>
      <SessionApprovalPrompt onDockedChange={setApprovalDocked} />
      {runtimeSessionId ? (
        <SessionPermissionPrompt
          sessionId={runtimeSessionId}
          permissions={permissions}
          onReply={(requestId, reply) => answerPermission(requestId, reply)}
        />
      ) : null}
      {question ? (
        <div className="w-full">
          <QuestionPrompt
            key={question.id}
            ref={questionRef}
            request={question}
            onReply={(requestId, answers) => answerQuestion(requestId, answers)}
            onReject={(requestId) => {
              // Dismissing a question ends the turn it holds, as on the session page.
              void rejectQuestion(requestId)
                .catch(() => undefined)
                .finally(() => void cancel());
            }}
            onDiscuss={(text) => steer.mutateAsync({ sessionId, text })}
            onActionChange={onActionChange}
          />
        </div>
      ) : null}
    </>
  );

  const draftScope = useMemo(() => ({ kind: 'session' as const, sessionId }), [sessionId]);
  const docked = !!question || approvalDocked || permissions.length > 0;

  // Esc stops a running turn. A menu in the editor (`@`) that takes the Esc marks it handled.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !onStop) return;
    event.preventDefault();
    onStop();
  };

  return (
    <div onKeyDown={onKeyDown}>
      <SessionChatInput
        projectId={projectId}
        sessionId={sessionId}
        draftScope={draftScope}
        hideAgentPicker
        hideModelPicker
        underbarPlacement="inline"
        slashMenuPlacement="above"
        // The message column already carries the gutter: the card's edges are its edges.
        parentClassName="max-w-none px-0"
        placeholder={placeholder}
        // Static: the rotating tips (⌘K, `/` commands) are for the session page.
        hint={placeholder}
        prefill={prefill ?? null}
        isBusy={session.isBusy}
        onStop={onStop}
        canStop={!!onStop}
        isSending={steer.isPending}
        onSend={handleSend}
        inputSlot={inputSlot}
        questionActive={docked}
        lockForQuestion={!!question}
        lockForApproval={permissions.length > 0 && session.isBusy}
        onCustomAnswer={(text) => questionRef.current?.submitCustomAnswer(text)}
        questionButtonLabel={question ? questionAction.label : null}
        questionCanAct={questionAction.canAct}
        onQuestionAction={() => questionRef.current?.performAction()}
      />
    </div>
  );
}
