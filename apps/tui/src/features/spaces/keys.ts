/**
 * The Spaces screen's key table (scope `spaces`), spliced into the help overlay by
 * `src/keymap.ts`.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, matchesIn } from '../../chords.ts';

const bind = (id: string, chords: Binding['chords'], description: string): Binding => ({
  id: `spaces.${id}`,
  scope: 'spaces',
  chords,
  description,
});

export const SPACES_KEYS: readonly Binding[] = [
  bind('down', [{ key: 'j' }, { key: 'down' }], 'Move down.'),
  bind('up', [{ key: 'k' }, { key: 'up' }], 'Move up.'),
  bind('first', [{ key: 'g' }], 'Go to the first row.'),
  bind('last', [{ key: 'G' }], 'Go to the last row.'),
  bind('open', [{ key: 'return' }], 'Open the space, or open the thread as a session.'),
  bind('new', [{ key: 'n' }], 'Start a new thread in the open space.'),
  bind('browser', [{ key: 'o' }], 'Open the space in the browser.'),
  bind('refresh', [{ key: 'r' }], 'Reload the list.'),
  bind('back', [{ key: 'escape' }], 'Leave the threads, or leave the screen.'),
] as const;

/** True when `event` matches any chord of the Spaces binding with this id. */
export function matchesSpacesBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(SPACES_KEYS, event, `spaces.${id}`);
}
