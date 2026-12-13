/**
 * The toast of a failed write: a write the API held for a person (202, a
 * suggestion, `isHeldWrite`) says it was sent as a suggestion, with the held
 * answer's message; any other failure keeps its error toast (Drive-style
 * Access Plan A7.7).
 */
import { agentConfigHeld, connectorRulesHeld, driveWriteHeld, isHeldWrite } from '@kortix/sdk';

import { errorToast, infoToast } from '../../primitives/toast';

/** `held`: the suggestion toast was shown; `failed`: the error toast. */
export function toastWriteFailure(error: unknown, text: { suggested: string; failed: string }): 'held' | 'failed' {
  if (isHeldWrite(error)) {
    const held = agentConfigHeld(error) ?? connectorRulesHeld(error) ?? driveWriteHeld(error);
    infoToast(text.suggested, held ? { description: held.message } : undefined);
    return 'held';
  }
  errorToast(text.failed);
  return 'failed';
}
