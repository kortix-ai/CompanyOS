/**
 * The Goals screen's key table.
 *
 * Same `Binding` shape as `src/keymap.ts`, which splices this array into the
 * help overlay (`?`).
 *
 * A binding that is not in this table does not exist: the Goals screen never
 * compares `key.name` inline.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, matchesIn } from '../../chords.ts';

export const GOALS_KEYS: readonly Binding[] = [
  {
    id: 'goals.down',
    scope: 'goals',
    chords: [{ key: 'j' }, { key: 'down' }],
    description: 'Move down.',
  },
  {
    id: 'goals.up',
    scope: 'goals',
    chords: [{ key: 'k' }, { key: 'up' }],
    description: 'Move up.',
  },
  { id: 'goals.first', scope: 'goals', chords: [{ key: 'g' }], description: 'Go to the top.' },
  { id: 'goals.last', scope: 'goals', chords: [{ key: 'G' }], description: 'Go to the bottom.' },
  {
    id: 'goals.open',
    scope: 'goals',
    chords: [{ key: 'return' }],
    description: 'Open the goal, or the linked session under the cursor.',
  },
  {
    id: 'goals.new',
    scope: 'goals',
    chords: [{ key: 'n' }],
    description: 'Start a goal: describe the outcome; the agent writes the done criteria.',
  },
  {
    id: 'goals.reply',
    scope: 'goals',
    chords: [{ key: 'a' }],
    description: "Answer the goal's question (wakes its owner session).",
  },
  {
    id: 'goals.stop',
    scope: 'goals',
    chords: [{ key: 's' }],
    description: 'Stop the goal (asks first).',
  },
  {
    id: 'goals.pause',
    scope: 'goals',
    chords: [{ key: 'p' }],
    description: 'Pause the goal, or resume a paused one.',
  },
  {
    id: 'goals.restart',
    scope: 'goals',
    chords: [{ key: 'R' }],
    description: 'Start a stopped goal again.',
  },
  {
    id: 'goals.web',
    scope: 'goals',
    chords: [{ key: 'o' }],
    description: 'Open the goal in the browser.',
  },
  { id: 'goals.refresh', scope: 'goals', chords: [{ key: 'r' }], description: 'Reload the goals.' },
  {
    id: 'goals.confirm',
    scope: 'goals',
    chords: [{ key: 'y' }, { key: 'return' }],
    description: 'Confirm.',
  },
  { id: 'goals.deny', scope: 'goals', chords: [{ key: 'n' }], description: 'Decline.' },
  {
    id: 'goals.back',
    scope: 'goals',
    chords: [{ key: 'escape' }],
    description: 'Leave the detail, the input, or the screen.',
  },
] as const;

/** True when `event` matches any chord of the Goals binding with this id. */
export function matchesGoalsBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(GOALS_KEYS, event, id);
}
