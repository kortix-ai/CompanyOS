/**
 * Chords: the types, the event normalization, the matching and the printing
 * every key table is built from.
 *
 * It imports no table. Each feature's `keys.ts` imports this file and
 * `keymap.ts` imports the tables, so the graph has one direction and any of
 * them may be the module a program enters through.
 */

import type { KeyEvent } from '@opentui/core';

/**
 * Where a binding applies.
 *
 * `global` is active on every screen. `modal` is the generic list/picker/dialog
 * navigation `ui/list.tsx` and `ui/modal.tsx` bind — it is not a route. Every
 * other member is a focus region or a route and is owned by that feature's
 * `keys.ts`.
 */
export type KeyScope =
  | 'global'
  | 'agents'
  | 'sidebar'
  | 'transcript'
  | 'composer'
  | 'terminal'
  | 'files'
  | 'drive'
  | 'repo'
  | 'artifacts'
  | 'inbox'
  | 'approvals'
  | 'goals'
  | 'memory'
  | 'spaces'
  | 'loops'
  | 'audit'
  | 'review'
  | 'apps'
  | 'customize'
  | 'providers'
  | 'connectors'
  | 'connect'
  | 'login'
  | 'account'
  | 'ports'
  | 'links'
  | 'modal';

/** A single chord: a key name plus the modifiers that must be held. */
export interface Chord {
  /** `KeyEvent.name`, lowercase (`'c'`, `'tab'`, `'up'`, `'escape'`, `'pageup'`). */
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  /** Alt / Option. See `matchesChord` for the two flags a terminal reports it on. */
  alt?: boolean;
}

export interface Binding {
  /** Stable id a handler switches on. Unique across every table. */
  id: string;
  scope: KeyScope;
  chords: Chord[];
  /** Imperative, one line, for the help overlay. */
  description: string;
}

export function chord(key: string, modifiers: Omit<Chord, 'key'> = {}): Chord {
  return { key, ...modifiers };
}

/**
 * One key plus its shift state, in the single form both sides compare in.
 *
 * A terminal reports a capital letter two ways: name `G` with `shift:false`
 * (raw mode) or name `g` with `shift:true` (kitty protocol). Both mean the
 * same chord, so an uppercase single letter always normalizes to
 * lowercase + shift. Without this, `chord('G')` also matched a plain `g` —
 * `list.last` then swallowed `list.first`.
 */
export function normalizeKey(name: string, shift: boolean): { key: string; shift: boolean } {
  if (name.length === 1 && name >= 'A' && name <= 'Z')
    return { key: name.toLowerCase(), shift: true };
  return { key: name.toLowerCase(), shift };
}

/**
 * Shift is part of the identity of a named key (`Tab` vs `Shift+Tab`) and of a
 * letter or digit, but not of punctuation: `?` is shift+`/` on a US layout and
 * arrives as name `?` with `shift` set on some terminals and clear on others.
 */
export function shiftIsSignificant(key: string): boolean {
  return key.length > 1 || /[a-z0-9]/i.test(key);
}

/**
 * True when the event carries Alt/Option, under EITHER terminal convention.
 *
 * A raw terminal sends Alt as an ESC prefix: `Alt+T` is the two bytes
 * `ESC t`, which OpenTUI's `parseKeypress` reports as
 * `{ name: 't', meta: true, option: false }` (`metaKeyCodeRe` branch,
 * `@opentui/core/chunk-bun-37s3zwb6.js:5447`). The kitty keyboard protocol
 * reports the same press as `{ option: true, meta: true }`
 * (`:5019`). Testing `option` alone — which this matcher did through wave 1 —
 * means no `alt` chord ever fires outside kitty, so `Alt+T`, `Alt+F` and the
 * whole terminal-panel table were dead in Terminal.app and iTerm2.
 */
export function altPressed(event: KeyEvent): boolean {
  return Boolean(event.option) || Boolean(event.meta);
}

/** True when `event` is this chord. */
/**
 * What macOS Option+key types on a US layout, back to the key.
 *
 * Terminal.app, iTerm2 and Ghostty send Option as a character, not as Alt,
 * unless the user turns on "Use Option as Meta" / `macos-option-as-alt`:
 * Option+B arrives as `∫`, Option+T as `†`. Without this table every Alt
 * chord was dead on a stock Mac (reported). Option+E, I, N, U and ` are dead
 * keys there: they send nothing until the next key, so no app can see them —
 * those chords have a slash command (`/effort`, `/info`, `/account`).
 *
 * Only outside a text input: in the composer an Option character is typed
 * (`app-keys.ts` → `isComposerText`).
 */
export const MAC_OPTION_KEYS: Readonly<Record<string, string>> = {
  å: 'a',
  '∫': 'b',
  ç: 'c',
  '∂': 'd',
  ƒ: 'f',
  '©': 'g',
  '˙': 'h',
  '∆': 'j',
  '˚': 'k',
  '¬': 'l',
  µ: 'm',
  ø: 'o',
  π: 'p',
  œ: 'q',
  '®': 'r',
  ß: 's',
  '†': 't',
  '√': 'v',
  '∑': 'w',
  '≈': 'x',
  '¥': 'y',
  Ω: 'z',
  '“': '[',
  '‘': ']',
};

/** The key a macOS Option character stands for, or null. */
export function macOptionKey(event: KeyEvent): string | null {
  if (event.ctrl) return null;
  const typed = event.sequence ?? event.name ?? '';
  return MAC_OPTION_KEYS[typed] ?? null;
}

export function matchesChord(event: KeyEvent, target: Chord): boolean {
  // A stock macOS terminal: Option+key arrives as a character, not as Alt.
  if (target.alt && !target.ctrl && !target.shift && macOptionKey(event) === target.key)
    return true;
  if (!event.name) return false;
  const pressed = normalizeKey(event.name, Boolean(event.shift));
  const wanted = normalizeKey(target.key, Boolean(target.shift));
  if (pressed.key !== wanted.key) return false;
  if (Boolean(target.ctrl) !== Boolean(event.ctrl)) return false;
  // An Esc can arrive with meta set: a doubled ESC (`ESC ESC`, a quick double tap, or a
  // terminal with Option-as-Meta) parses as meta+escape. No binding means Alt+Esc, so it is Esc;
  // refusing it left every panel open with nothing on screen saying why.
  const metaEscape = wanted.key === 'escape' && !target.alt;
  if (!metaEscape && Boolean(target.alt) !== altPressed(event)) return false;
  if (shiftIsSignificant(wanted.key) && pressed.shift !== wanted.shift) return false;
  return true;
}

/** True when `event` matches any chord of the binding with this id in `table`. */
export function matchesIn(table: readonly Binding[], event: KeyEvent, id: string): boolean {
  const binding = table.find((entry) => entry.id === id);
  if (!binding) return false;
  return binding.chords.some((chord) => matchesChord(event, chord));
}

/** Render one chord the way the help overlay and hints print it. */
export function formatChord(target: Chord): string {
  const parts: string[] = [];
  if (target.ctrl) parts.push('Ctrl');
  if (target.alt) parts.push('Alt');
  // An uppercase letter prints as itself (`G`); anything else shifted prints
  // its modifier (`Shift+Tab`).
  const upper = target.key.length === 1 && target.key >= 'A' && target.key <= 'Z';
  if (target.shift && !upper) parts.push('Shift');
  const NAMES: Record<string, string> = {
    return: 'Enter',
    escape: 'Esc',
    pageup: 'PgUp',
    pagedown: 'PgDn',
    up: '↑',
    down: '↓',
    left: '←',
    right: '→',
    tab: 'Tab',
    space: 'Space',
    linefeed: 'Ctrl+J',
  };
  parts.push(NAMES[target.key] ?? target.key);
  return parts.join('+');
}

export function formatBinding(binding: Binding): string {
  return binding.chords.map(formatChord).join(' / ');
}
