/**
 * The one keymap.
 *
 * Every binding the TUI answers to is declared once, in a `Binding` row. The
 * help overlay (`?`) renders from these rows, so a binding that is not in a
 * table is not discoverable and must not exist. Handlers match with
 * `matchesBinding`, never by comparing `key.name` inline.
 *
 * ── Two tables, one surface ──
 * `KEYMAP` below holds what THIS file owns: the app-wide chords (quit, help,
 * focus, routes) and the generic list navigation `ui/list.tsx` binds. Every
 * feature folder owns its own `keys.ts` in the same shape. `allBindings()`
 * concatenates all of them, and that is what the help overlay, the README
 * generator and `matchesBinding` read.
 */

import type { KeyEvent } from '@opentui/core';

import { ACCOUNT_KEYS } from './features/account/keys.ts';
import { APPROVALS_KEYS } from './features/approvals/keys.ts';
import { APPS_KEYS } from './features/apps/keys.ts';
import { ARTIFACTS_KEYS } from './features/artifacts/keys.ts';
import { AUDIT_KEYS } from './features/audit/keys.ts';
import { CUSTOMIZE_KEYS } from './features/customize/keys.ts';
import { PROVIDERS_KEYS } from './features/providers/keys.ts';
import { CONNECT_KEYS, CONNECTORS_KEYS } from './features/connectors/keys.ts';
import { DRIVE_KEYS } from './features/drive/keys.ts';
import { FILES_KEYS } from './features/files/keys.ts';
import { GOALS_KEYS } from './features/goals/keys.ts';
import { INBOX_KEYS } from './features/inbox/keys.ts';
import { LINKS_KEYS } from './features/links/keys.ts';
import { LOGIN_KEYS } from './features/login/keys.ts';
import { LOOPS_KEYS } from './features/loops/keys.ts';
import { MEMORY_KEYS } from './features/memory/keys.ts';
import { PORTS_KEYS } from './features/ports/keys.ts';
import { REPO_KEYS } from './features/repo/keys.ts';
import { REVIEW_KEYS } from './features/review/keys.ts';
import { COMPOSER_KEYMAP } from './features/session/composer/keys.ts';
import { TRANSCRIPT_KEYS } from './features/session/transcript/keys.ts';
import { AGENTS_KEYS } from './features/agents/keys.ts';
import { SIDEBAR_KEYS } from './features/sidebar/keys.ts';
import { SPACES_KEYS } from './features/spaces/keys.ts';
import { TERMINAL_KEYMAP } from './features/terminal/keys.ts';
import { type Binding, type KeyScope, chord, formatBinding, matchesIn } from './chords.ts';

export {
  type Binding,
  type Chord,
  type KeyScope,
  altPressed,
  formatBinding,
  formatChord,
  macOptionKey,
  matchesChord,
} from './chords.ts';

/** Help-overlay section titles, in the order the overlay prints them. */
export const SCOPE_ORDER: readonly KeyScope[] = [
  'global',
  'agents',
  'sidebar',
  'transcript',
  'composer',
  'terminal',
  'files',
  'drive',
  'repo',
  'artifacts',
  'inbox',
  'approvals',
  'goals',
  'memory',
  'spaces',
  'loops',
  'audit',
  'review',
  'apps',
  'customize',
  'providers',
  'connectors',
  'connect',
  'account',
  'login',
  'ports',
  'links',
  'modal',
] as const;

export const SCOPE_TITLE: Record<KeyScope, string> = {
  global: 'Anywhere',
  agents: 'Agents panel',
  sidebar: 'Sidebar',
  transcript: 'Transcript',
  composer: 'Composer',
  terminal: 'Terminal panel',
  files: 'Files',
  drive: 'Drive',
  repo: 'Repository',
  artifacts: 'Artifacts',
  inbox: 'Inbox',
  approvals: 'Approvals',
  goals: 'Goals',
  memory: 'Company memory',
  spaces: 'Channels and DMs',
  loops: 'Triggers',
  audit: 'Session audit',
  review: 'Review',
  apps: 'Apps',
  customize: 'Customize',
  providers: 'Model providers',
  connectors: 'Connectors',
  connect: 'Connect',
  account: 'Workspace members',
  login: 'Login',
  ports: 'Ports panel',
  links: 'Links panel',
  modal: 'Lists, pickers and dialogs',
};

/**
 * The bindings this file owns.
 *
 * Feature bindings live in that feature's `keys.ts`; `allBindings()` joins
 * them. Nothing here may repeat an id a feature table declares.
 */
export const KEYMAP: readonly Binding[] = [
  // — global —
  {
    id: 'suspend',
    scope: 'global',
    chords: [chord('z', { ctrl: true })],
    description:
      'Suspend to the shell, as any terminal program does; `fg` brings it back. Inside the terminal panel Ctrl+Z belongs to the shell.',
  },
  {
    id: 'quit',
    scope: 'global',
    chords: [chord('c', { ctrl: true }), chord('q', { ctrl: true })],
    description:
      'Quit. Ctrl+C asks once, then quits on the second press. Inside the terminal panel Ctrl+C ' +
      'belongs to the shell and only Ctrl+Q quits.',
  },
  {
    id: 'help',
    scope: 'global',
    chords: [chord('?')],
    description: 'Show this help. Not while a text input or the terminal has focus.',
  },
  {
    id: 'focus.next',
    scope: 'global',
    chords: [chord('tab')],
    description:
      'Focus the next region: sidebar → transcript → composer → terminal. With the sidebar hidden, Tab stays in the input (or moves to an open terminal). Inside the terminal panel Tab belongs to the shell; Alt+J leaves the panel.',
  },
  {
    id: 'focus.prev',
    scope: 'global',
    chords: [chord('tab', { shift: true })],
    description: 'Focus the previous region. Inside the terminal panel it belongs to the shell.',
  },
  {
    id: 'switcher',
    scope: 'global',
    chords: [chord('p', { ctrl: true })],
    description: 'Pick a session above the input. Same as /sessions.',
  },
  {
    id: 'session.new',
    scope: 'global',
    chords: [chord('n', { ctrl: true })],
    description: 'Start a new session. Same as /new.',
  },
  {
    id: 'panel.terminal',
    scope: 'global',
    chords: [chord('t', { alt: true }), chord('t', { ctrl: true })],
    description: 'Toggle the terminal panel.',
  },
  {
    // `Alt+K` by the same test as `Alt+J` (`features/terminal/keys.ts`): the
    // default keymaps of bash, zsh, fish, Claude Code, Gemini CLI, OpenCode and
    // pi leave it unbound (checked 2026-12-05), it is two plain bytes (`ESC k`)
    // on a legacy terminal, and Option+K (`˚`) is not a dead key on a Mac. It
    // sits next to `J`, the chord that comes back.
    id: 'panel.terminalFull',
    scope: 'global',
    chords: [chord('k', { alt: true })],
    description:
      'Open the session terminal full screen: your own terminal, attached to the same shell ' +
      'as the panel. Alt+J returns. Same as /terminal full.',
  },
  {
    id: 'tabs.prev',
    scope: 'global',
    chords: [chord('[', { alt: true }), chord('pageup', { ctrl: true })],
    description: 'Open the previous session tab.',
  },
  {
    id: 'tabs.next',
    scope: 'global',
    chords: [chord(']', { alt: true }), chord('pagedown', { ctrl: true })],
    description: 'Open the next session tab.',
  },
  {
    id: 'links',
    scope: 'global',
    chords: [chord('l', { alt: true })],
    description:
      'Open the Links panel: every URL in the transcript and on the terminal screen, ' +
      'wrapped ones rejoined. Enter opens one in the browser.',
  },
  {
    id: 'ports',
    scope: 'global',
    chords: [chord('p', { alt: true })],
    description: 'Open the Ports panel: sandbox ports detected in output, and every local forward.',
  },
  {
    id: 'screen.files',
    scope: 'global',
    chords: [chord('f', { alt: true })],
    description: 'Open the files screen. Not in the input: there Option+→ (Alt+F) moves one word forward.',
  },
  {
    id: 'screen.review',
    scope: 'global',
    chords: [chord('r', { alt: true })],
    description: 'Open the review screen.',
  },
  {
    id: 'screen.apps',
    scope: 'global',
    chords: [chord('a', { alt: true })],
    description: 'Open the apps screen.',
  },
  {
    id: 'screen.customize',
    scope: 'global',
    chords: [chord('c', { alt: true })],
    description: 'Open the customize screen.',
  },
  {
    id: 'screen.account',
    scope: 'global',
    chords: [chord('u', { alt: true })],
    description: 'Open the workspace members screen: members, invites, billing.',
  },
  {
    // `Alt+H` is FIRST because `Ctrl+H` is the ASCII backspace byte (0x08).
    // A legacy terminal cannot tell the two apart, and OpenTUI's parser reports
    // the byte as `{ name: 'backspace', ctrl: false }` — measured — so the
    // Ctrl chord can never match there. It is kept for the kitty keyboard
    // protocol, which does report `{ name: 'h', ctrl: true }`.
    id: 'hosts',
    scope: 'global',
    chords: [chord('h', { alt: true }), chord('h', { ctrl: true })],
    description:
      'Switch host. Ctrl+H needs the kitty keyboard protocol: the byte it sends is Backspace.',
  },
  {
    id: 'back',
    scope: 'global',
    chords: [chord('escape')],
    description: 'Close the overlay, leave the screen, or move focus back to the composer.',
  },

  // — the generic list, picker and dialog navigation (`ui/list.tsx`) —
  {
    id: 'list.down',
    scope: 'modal',
    chords: [chord('j'), chord('down')],
    description: 'Move down.',
  },
  { id: 'list.up', scope: 'modal', chords: [chord('k'), chord('up')], description: 'Move up.' },
  { id: 'list.first', scope: 'modal', chords: [chord('g')], description: 'Go to the first row.' },
  { id: 'list.last', scope: 'modal', chords: [chord('G')], description: 'Go to the last row.' },
  {
    id: 'list.pageDown',
    scope: 'modal',
    chords: [chord('pagedown')],
    description: 'Page down.',
  },
  { id: 'list.pageUp', scope: 'modal', chords: [chord('pageup')], description: 'Page up.' },
  { id: 'list.open', scope: 'modal', chords: [chord('return')], description: 'Open the row.' },
] as const;

/** Every binding in the app: this file's table plus every feature's, in help-overlay order. */
const BINDINGS: readonly Binding[] = [
  KEYMAP,
  AGENTS_KEYS,
  SIDEBAR_KEYS,
  TRANSCRIPT_KEYS,
  COMPOSER_KEYMAP,
  TERMINAL_KEYMAP,
  FILES_KEYS,
  DRIVE_KEYS,
  REPO_KEYS,
  ARTIFACTS_KEYS,
  INBOX_KEYS,
  APPROVALS_KEYS,
  GOALS_KEYS,
  MEMORY_KEYS,
  SPACES_KEYS,
  LOOPS_KEYS,
  AUDIT_KEYS,
  REVIEW_KEYS,
  APPS_KEYS,
  CUSTOMIZE_KEYS,
  PROVIDERS_KEYS,
  CONNECTORS_KEYS,
  CONNECT_KEYS,
  ACCOUNT_KEYS,
  LOGIN_KEYS,
  PORTS_KEYS,
  LINKS_KEYS,
].flat();

export function allBindings(): readonly Binding[] {
  return BINDINGS;
}

/** The binding with this id, from any table, or undefined. */
export function bindingFor(id: string): Binding | undefined {
  return BINDINGS.find((binding) => binding.id === id);
}

/** True when `event` matches any chord of the binding with this id. */
export function matchesBinding(event: KeyEvent, id: string): boolean {
  return matchesIn(BINDINGS, event, id);
}

/** Every binding in one scope, across every table. */
export function bindingsForScope(scope: KeyScope): Binding[] {
  return allBindings().filter((binding) => binding.scope === scope);
}

/** The chord list for one binding id, as a status-bar hint prints it. */
export function hintFor(id: string): string {
  const binding = bindingFor(id);
  return binding ? formatBinding(binding) : '';
}
