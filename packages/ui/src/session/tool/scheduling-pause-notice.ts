/**
 * The paused-scheduling card's rule lives in the SDK (`schedulingPauseNotice`,
 * `@kortix/sdk`), so web and mobile draw it the same way. This module keeps
 * the transcript's one question about it.
 */
import { useMemo } from 'react';
import { pausedScheduledTriggers, toolCallScheduledTriggers, type ScheduledTriggerCall, type SessionLogBlock } from '@kortix/sdk';
import { useSchedulingState } from '@kortix/sdk/react';

import { useSessionConnectRequests } from '../prompts/session-connect-card';

export { schedulingPauseNotice, type SchedulingPauseNotice } from '@kortix/sdk';

/**
 * The call armed a schedule a pause may hold: the transcript keeps that call
 * out of its burst, so the card under it stays in view. A row the call
 * reported held counts on its own. A row it reported no state for (a daemon
 * older than the card) counts while the project pauses its triggers now
 * (`schedulingPaused`, from `useLiveSchedulingPaused`).
 */
export function callArmedWhilePaused(triggers: readonly ScheduledTriggerCall[], schedulingPaused = false): boolean {
  return pausedScheduledTriggers(triggers).some((trigger) => trigger.scheduling !== null || schedulingPaused);
}

/**
 * Whether the session's project pauses its triggers now. Reads the live state
 * only when a call in `blocks` armed a row with no reported state, and only
 * in a session that can act on it (the connect-requests context names the
 * project); otherwise false, with no request.
 */
export function useLiveSchedulingPaused(blocks: readonly SessionLogBlock[]): boolean {
  const projectId = useSessionConnectRequests()?.projectId ?? null;
  const unreported = useMemo(
    () => blocks.some((block) => block.type === 'tool_call' && toolCallScheduledTriggers(block).some((trigger) => trigger.scheduling === null)),
    [blocks],
  );
  const live = useSchedulingState(unreported ? projectId : null);
  return live.data?.paused === true;
}
