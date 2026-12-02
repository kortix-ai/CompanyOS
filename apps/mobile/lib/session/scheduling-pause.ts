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

/**
 * The rows a call armed that a pause may hold: reported held (`scheduling.paused`,
 * not exempt), or with no reported state (a daemon older than the card), which
 * the live state decides.
 */
export function pausedTriggersOfCall(call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>): ScheduledTriggerCall[] {
  return pausedScheduledTriggers(toolCallScheduledTriggers(call));
}

/**
 * The call stands out of its burst so its notice stays in view: a row it
 * reported held counts on its own; a row with no reported state counts while
 * the project pauses its triggers now (`schedulingPaused`). Same rule as web.
 */
export function callHeldByPause(call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'>, schedulingPaused: boolean): boolean {
  return pausedTriggersOfCall(call).some((trigger) => trigger.scheduling !== null || schedulingPaused);
}

/** A call in `blocks` armed a row with no reported state: only then the live state is worth a read. */
export function hasUnreportedSchedule(blocks: ReadonlyArray<{ type: string }>): boolean {
  return blocks.some(
    (block) => block.type === 'tool_call' && toolCallScheduledTriggers(block as ToolCallBlock).some((trigger) => trigger.scheduling === null),
  );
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
