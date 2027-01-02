/**
 * Tab cycling in the project shell: Mod+Alt+Arrow and Mod+Shift+bracket move
 * through the open tabs, wrap at both ends, and leave every other chord alone.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator });

let pathname = '';
const pushed: string[] = [];
const router = { push: (href: string) => pushed.push(href), prefetch: () => undefined };
mock.module('next/navigation', () => ({ useRouter: () => router, usePathname: () => pathname }));

const { useProjectShellShortcuts } = await import('./use-project-shell-shortcuts');
const { CUSTOMIZE_TAB_ID, useProjectSessionTabsStore } = await import(
  '@/stores/project-session-tabs-store'
);

const PROJECT = 'project-1';
const session = (id: string) => `/workspaces/${PROJECT}/sessions/${id}`;

function Probe() {
  useProjectShellShortcuts({ projectId: PROJECT });
  return null;
}

let root: Root;
beforeEach(() => {
  pushed.length = 0;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

/** Presses one chord on `path` with `tabs` open; returns where it went and whether it was claimed. */
function press(path: string, tabs: string[], code: string, modifiers: string) {
  pathname = path;
  act(() => {
    useProjectSessionTabsStore.getState().setTabs(PROJECT, tabs);
    root.render(<Probe key={path} />);
  });
  const event = new win.KeyboardEvent('keydown', {
    code,
    cancelable: true,
    ctrlKey: modifiers.includes('ctrl'),
    metaKey: modifiers.includes('meta'),
    altKey: modifiers.includes('alt'),
    shiftKey: modifiers.includes('shift'),
  });
  win.dispatchEvent(event);
  return { to: pushed.splice(0), claimed: event.defaultPrevented };
}

const TABS = ['a', CUSTOMIZE_TAB_ID, 'c'];
const CHORDS = [
  { next: 'ArrowRight', previous: 'ArrowLeft', modifiers: 'ctrl+alt' },
  { next: 'BracketRight', previous: 'BracketLeft', modifiers: 'ctrl+shift' },
];

for (const { next, previous, modifiers } of CHORDS) {
  const go = (path: string, code: string, tabs = TABS) => press(path, tabs, code, modifiers);

  test(`${modifiers}: steps to the neighbor and wraps at both ends`, () => {
    const customize = `/workspaces/${PROJECT}/customize`;
    expect(go(session('a'), next)).toEqual({ to: [customize], claimed: true });
    expect(go(customize, next)).toEqual({ to: [session('c')], claimed: true });
    expect(go(session('c'), next)).toEqual({ to: [session('a')], claimed: true });
    expect(go(session('c'), previous)).toEqual({ to: [customize], claimed: true });
    expect(go(session('a'), previous)).toEqual({ to: [session('c')], claimed: true });
  });

  test(`${modifiers}: with no active tab, next is the first tab and previous the last`, () => {
    expect(go(`/workspaces/${PROJECT}`, next).to).toEqual([session('a')]);
    expect(go(`/workspaces/${PROJECT}`, previous).to).toEqual([session('c')]);
  });

  test(`${modifiers}: from a session that is not an open tab`, () => {
    expect(go(session('closed'), next).to).toEqual([session('a')]);
    expect(go(session('closed'), previous, ['a', 'b', 'c']).to).toEqual([session('b')]);
    expect(go(session('closed'), previous, ['a']).to).toEqual([session('a')]);
  });

  test(`${modifiers}: with no open tabs the key stays with the browser`, () => {
    expect(go(session('a'), next, [])).toEqual({ to: [], claimed: false });
    expect(go(session('a'), previous, [])).toEqual({ to: [], claimed: false });
  });
}

test('a chord with the wrong modifiers moves nothing', () => {
  const wrong = [
    ['ArrowRight', 'ctrl'],
    ['ArrowRight', 'ctrl+shift'],
    ['ArrowRight', 'ctrl+alt+shift'],
    ['ArrowRight', 'alt'],
    ['ArrowRight', 'ctrl+meta+alt'],
    ['BracketRight', 'ctrl'],
    ['BracketRight', 'ctrl+alt'],
    ['BracketLeft', 'ctrl+alt+shift'],
    ['BracketLeft', 'shift'],
    ['BracketLeft', 'ctrl+meta+shift'],
  ];
  for (const [code, modifiers] of wrong) {
    expect({ code, modifiers, ...press(session('a'), TABS, code, modifiers) }).toEqual({
      code,
      modifiers,
      to: [],
      claimed: false,
    });
  }
});
