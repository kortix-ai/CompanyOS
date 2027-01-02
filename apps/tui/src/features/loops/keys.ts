/**
 * The Loops screen's key table (scope `loops`), spliced into the help overlay by
 * `src/keymap.ts`.
 *
 * Text typed into the create form is not a binding: it is read by `editText`.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, matchesIn } from '../../chords.ts';

const bind = (id: string, chords: Binding['chords'], description: string): Binding => ({
  id: `loops.${id}`,
  scope: 'loops',
  chords,
  description,
});

export const LOOPS_KEYS: readonly Binding[] = [
  bind('down', [{ key: 'j' }, { key: 'down' }], 'Move down.'),
  bind('up', [{ key: 'k' }, { key: 'up' }], 'Move up.'),
  bind('first', [{ key: 'g' }], 'Go to the first trigger.'),
  bind('last', [{ key: 'G' }], 'Go to the last trigger.'),
  bind('details', [{ key: 'return' }], 'Show the full prompt and the last run of the trigger.'),
  bind('new', [{ key: 'n' }], 'Create a trigger in this session.'),
  bind('toggle', [{ key: 'space' }], 'Pause or resume the selected trigger.'),
  bind('run', [{ key: 'x' }], 'Run the selected trigger now. The schedule does not move.'),
  bind('delete', [{ key: 'd' }], 'Delete the selected trigger (asks first).'),
  bind('refresh', [{ key: 'r' }], 'Reload the triggers.'),
  bind('confirm', [{ key: 'y' }], 'Confirm the delete.'),
  bind('deny', [{ key: 'n' }], 'Decline the delete.'),
  bind('field', [{ key: 'tab' }], 'In the create form: switch between prompt and schedule.'),
  bind('back', [{ key: 'escape' }], 'Close the form or details, or leave the screen.'),
] as const;

/** True when `event` matches any chord of the Loops binding with this id. */
export function matchesLoopsBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(LOOPS_KEYS, event, `loops.${id}`);
}

/** The fields of a key event `editText` reads. */
export interface TextKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  option?: boolean;
  meta?: boolean;
}

/**
 * Apply one key press to a single-line text value. Backspace deletes the last
 * character; a printable character with no modifier is appended. Returns
 * `null` for any other key.
 */
export function editText(value: string, key: TextKey): string | null {
  if (key.name === 'backspace') return value.slice(0, -1);
  if (key.ctrl || key.option || key.meta) return null;
  const text = key.sequence;
  if (!text || text.length !== 1) return null;
  const code = text.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return null;
  return value + text;
}
