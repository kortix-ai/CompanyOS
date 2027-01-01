/**
 * The Inbox screen's key table.
 *
 * Same `Binding` shape as `src/keymap.ts`, which splices this array into the
 * help overlay (`?`). A binding that is not in this table does not exist.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, matchesIn } from '../../chords.ts';

export const INBOX_KEYS: readonly Binding[] = [
  {
    id: 'inbox.down',
    scope: 'inbox',
    chords: [{ key: 'j' }, { key: 'down' }],
    description: 'Move down.',
  },
  {
    id: 'inbox.up',
    scope: 'inbox',
    chords: [{ key: 'k' }, { key: 'up' }],
    description: 'Move up.',
  },
  { id: 'inbox.first', scope: 'inbox', chords: [{ key: 'g' }], description: 'Go to the newest.' },
  { id: 'inbox.last', scope: 'inbox', chords: [{ key: 'G' }], description: 'Go to the oldest.' },
  {
    id: 'inbox.open',
    scope: 'inbox',
    chords: [{ key: 'return' }],
    description: 'Mark read and open it: the session, or the web page.',
  },
  {
    id: 'inbox.read',
    scope: 'inbox',
    chords: [{ key: 'm' }],
    description: 'Mark the selected notification read.',
  },
  {
    id: 'inbox.readAll',
    scope: 'inbox',
    chords: [{ key: 'a' }],
    description: 'Mark every notification read.',
  },
  {
    id: 'inbox.filter',
    scope: 'inbox',
    chords: [{ key: 'f' }],
    description: 'Cycle the filter: all, unread, needs you.',
  },
  {
    id: 'inbox.web',
    scope: 'inbox',
    chords: [{ key: 'o' }],
    description: 'Open the notification in the browser.',
  },
  { id: 'inbox.refresh', scope: 'inbox', chords: [{ key: 'r' }], description: 'Reload the inbox.' },
  {
    id: 'inbox.back',
    scope: 'inbox',
    chords: [{ key: 'escape' }],
    description: 'Leave the inbox.',
  },
] as const;

/** True when `event` matches any chord of the Inbox binding with this id. */
export function matchesInboxBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(INBOX_KEYS, event, id);
}
