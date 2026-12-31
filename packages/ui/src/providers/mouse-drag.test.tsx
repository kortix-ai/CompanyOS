import { afterAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, create } from 'react-test-renderer';

import { turnViewportClassName } from '../session/turn/turn-viewport';
import { UiProvider } from './ui-provider';

// Chromium crashes the page when a mouse drag selects text and reaches content that
// `content-visibility: auto` skips. Only a real Chromium has the crash: these tests hold the two
// halves of the guard, the mark on the page and the rule that reads it.

const originals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map((key) => ({
  key,
  descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
}));
const window = new Window();
const { document } = window;
Object.defineProperty(globalThis, 'window', { value: window, configurable: true });
Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
afterAll(() => {
  for (const { key, descriptor } of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  window.happyDOM.abort();
});

const move = (buttons: number) => document.body.dispatchEvent(new window.MouseEvent('mousemove', { buttons, bubbles: true }));
const marked = () => document.documentElement.hasAttribute('data-mouse-drag');

test('the page is marked from the first move with the primary button held to the first move without it', () => {
  let host: ReturnType<typeof create> | undefined;
  act(() => {
    host = create(<UiProvider>{null}</UiProvider>);
  });
  move(0);
  expect(marked()).toBe(false);
  move(1);
  expect(marked()).toBe(true);
  move(3); // the secondary button joins
  expect(marked()).toBe(true);
  move(2); // only the secondary button: no text selection
  expect(marked()).toBe(false);

  move(1);
  act(() => host?.unmount());
  expect(marked()).toBe(false);
  move(1);
  expect(marked()).toBe(false);
});

test('a component that stops the event does not hide the drag', () => {
  let host: ReturnType<typeof create> | undefined;
  act(() => {
    host = create(<UiProvider>{null}</UiProvider>);
  });
  document.body.addEventListener('mousemove', (event) => event.stopImmediatePropagation(), { once: true });
  move(1);
  expect(marked()).toBe(true);
  act(() => host?.unmount());
});

test('the rule names the class of a contained turn', () => {
  const css = readFileSync(join(import.meta.dir, '../styles/theme.css'), 'utf8');
  const rule = /^\[data-mouse-drag\] \[class\*='([^']+)'\] \{\s*content-visibility: visible;/m.exec(css);
  expect(turnViewportClassName('measured', 'mt-12', 200, true)).toContain(rule?.[1] ?? 'no rule');
  expect(turnViewportClassName('measured', 'mt-12', 200, false)).not.toContain(rule?.[1] ?? 'no rule');
});
