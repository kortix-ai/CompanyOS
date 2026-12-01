/**
 * The schedules a tool call armed while the workspace pauses its triggers.
 * Detection reads the call's result (`toolCallScheduledTriggers`, `@kortix/sdk`),
 * never the prompt. The card's rule is the SDK's (`schedulingPauseNotice`,
 * through `useSchedulingPauseNotice`), the same rule web draws by.
 * `SchedulingPauseRow` draws it; `standaloneCallIdsFor` keeps the call out of
 * a burst so the notice renders in the transcript.
 */
import {
  pausedScheduledTriggers,
  toolCallScheduledTriggers,
  type ScheduledTriggerCall,
  type SchedulingPauseNotice,
  type ToolCallBlock,
} from '@kortix/sdk';

/** The rows a call armed and reported held by a pause (`scheduling.paused`, not exempt). */
export function pausedTriggersOfCall(call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>): ScheduledTriggerCall[] {
  return pausedScheduledTriggers(toolCallScheduledTriggers(call));
}

type Paused = Extract<SchedulingPauseNotice, { kind: 'paused' }>;

/** The sentence under the title, by kind and count, as web picks it. */
export function pauseBodyKey(notice: Paused): 'bodyMany' | 'bodyReminder' | 'bodyTrigger' {
  if (notice.pending.length > 1) return 'bodyMany';
  return notice.pending[0]?.kind === 'reminder' ? 'bodyReminder' : 'bodyTrigger';
}

/** Who can resume, for a viewer with no action: an owner or admin lifts the account switch; a manager the project's. */
export function pauseAskKey(notice: Paused): 'askOwner' | 'askManager' {
  return notice.resume.account ? 'askOwner' : 'askManager';
}
