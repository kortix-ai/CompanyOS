/**
 * The paused-scheduling card's rule lives in the SDK (`schedulingPauseNotice`,
 * `@kortix/sdk`), so web and mobile draw it the same way. This module keeps
 * the transcript's one question about it.
 */
import { pausedScheduledTriggers, type ScheduledTriggerCall } from '@kortix/sdk';

export { schedulingPauseNotice, type SchedulingPauseNotice } from '@kortix/sdk';

/**
 * The call reported a schedule held by a pause: the transcript keeps that
 * call out of its burst, so the card under it stays in view. Pure, from the
 * call alone, so it reads the call's own state, never the live one.
 */
export function callArmedWhilePaused(triggers: readonly ScheduledTriggerCall[]): boolean {
  return pausedScheduledTriggers(triggers).length > 0;
}
