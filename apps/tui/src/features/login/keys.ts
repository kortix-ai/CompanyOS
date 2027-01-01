/**
 * The login screen's key table.
 *
 * Same `Binding` shape as `src/keymap.ts`, which splices this array into the
 * help overlay (`?`).
 *
 * A binding that is not in this table does not exist: the login screen never
 * compares `key.name` inline.
 */

import type { KeyEvent } from '@opentui/core';

import { type Binding, matchesIn } from '../../chords.ts';

export const LOGIN_KEYS: readonly Binding[] = [
  {
    id: 'login.down',
    scope: 'login',
    chords: [{ key: 'j' }, { key: 'down' }],
    description: 'Move down the host list.',
  },
  {
    id: 'login.up',
    scope: 'login',
    chords: [{ key: 'k' }, { key: 'up' }],
    description: 'Move up the host list.',
  },
  {
    id: 'login.select',
    scope: 'login',
    chords: [{ key: 'return' }],
    description: 'Use the selected host. A host with no token opens the browser to sign in.',
  },
  {
    id: 'login.add',
    scope: 'login',
    chords: [{ key: 'n' }],
    description: 'Add a host: name and API URL, then sign in with the browser (or paste a token).',
  },
  {
    id: 'login.edit',
    scope: 'login',
    chords: [{ key: 'e' }],
    description: 'Sign in to the selected host again with the browser.',
  },
  {
    id: 'login.delete',
    scope: 'login',
    chords: [{ key: 'd' }],
    description: 'Remove the selected host (asks first).',
  },
  {
    id: 'login.confirm',
    scope: 'login',
    chords: [{ key: 'y' }],
    description: 'Confirm the removal.',
  },
  {
    id: 'login.deny',
    scope: 'login',
    chords: [{ key: 'n' }],
    description: 'Decline the removal.',
  },
  {
    id: 'login.field.next',
    scope: 'login',
    chords: [{ key: 'tab' }],
    description: 'Next form field.',
  },
  {
    id: 'login.field.prev',
    scope: 'login',
    chords: [{ key: 'tab', shift: true }],
    description: 'Previous form field.',
  },
  {
    id: 'login.submit',
    scope: 'login',
    chords: [{ key: 'return' }],
    description: 'Submit the form.',
  },
  {
    id: 'login.reopen',
    scope: 'login',
    chords: [{ key: 'o' }],
    description: 'While signing in: open the sign-in page in the browser again.',
  },
  {
    id: 'login.paste',
    scope: 'login',
    chords: [{ key: 't' }],
    description: 'While signing in: paste a token instead of using the browser.',
  },
  {
    id: 'login.cancel',
    scope: 'login',
    chords: [{ key: 'escape' }],
    description: 'Leave the form, the confirm, or the screen.',
  },
  {
    id: 'login.quit',
    scope: 'login',
    chords: [
      { key: 'c', ctrl: true },
      { key: 'q', ctrl: true },
    ],
    description: 'Quit from the login screen at once. There is no app behind it to arm.',
  },
] as const;

/** True when `event` matches any chord of the login binding with this id. */
export function matchesLoginBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(LOGIN_KEYS, event, id);
}
