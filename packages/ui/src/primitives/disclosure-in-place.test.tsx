/**
 * KRTX-6049: inside a transcript turn a row opens in one layout and keeps what it opened.
 *
 * The content used to animate `height: 0 → auto` and unmount when closed: every frame laid the
 * whole transcript out again, and opening a row a second time rendered (and highlighted) its
 * body anew, with every row inside it closed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window();
Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true });
Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true, writable: true });

const { Disclosure, DisclosureContent, DisclosureTrigger } = await import('./disclosure');
const { TurnViewport } = await import('../session/turn/turn-viewport');

let mounts = 0;
function Body() {
  const [count, setCount] = useState(0);
  useState(() => mounts++);
  return (
    <button type="button" data-testid="body" onClick={() => setCount((n) => n + 1)}>
      pressed {count}
    </button>
  );
}

function row(defaultOpen: boolean) {
  return (
    <TurnViewport turnId="t1">
      <Disclosure defaultOpen={defaultOpen}>
        <DisclosureTrigger>
          <div data-testid="row">Ran a command</div>
        </DisclosureTrigger>
        <DisclosureContent contentClassName="content">
          <Body />
        </DisclosureContent>
      </Disclosure>
    </TurnViewport>
  );
}

let root: Root | null = null;
let host: HTMLElement;
function mount(node: React.ReactElement) {
  mounts = 0;
  host = document.createElement('div');
  act(() => {
    root = createRoot(host);
    root.render(node);
  });
}
const find = (selector: string) => host.querySelector<HTMLElement>(selector);
const press = (testId: string) => act(() => find(`[data-testid="${testId}"]`)?.click());

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('a disclosure inside a transcript turn', () => {
  test('opens at its full height in one commit and fades in', () => {
    mount(row(false));
    expect(find('.content')).toBeNull();
    press('row');
    expect(find('.content')?.style.height).toBe('');
    expect(find('.content')?.className).toContain('fade-in-0');
  });

  test('closes at once and keeps its body: opening it again mounts nothing and restores its state', () => {
    mount(row(false));
    press('row');
    press('body');
    const body = find('[data-testid="body"]');
    press('row');
    expect(find('.content')?.style.display).toBe('none');
    press('row');
    expect(find('.content')?.style.display).toBe('');
    expect(find('[data-testid="body"]')).toBe(body);
    expect(body?.textContent).toBe('pressed 1');
    expect(mounts).toBe(1);
  });

  test('a closed body runs no effect: a timer in it stops', () => {
    let running = 0;
    function Timer() {
      useEffect(() => {
        running++;
        return () => void running--;
      }, []);
      return null;
    }
    mount(
      <TurnViewport turnId="t1">
        <Disclosure defaultOpen>
          <DisclosureTrigger>
            <div data-testid="row">Thinking</div>
          </DisclosureTrigger>
          <DisclosureContent>
            <Timer />
          </DisclosureContent>
        </Disclosure>
      </TurnViewport>,
    );
    expect(running).toBe(1);
    press('row');
    expect(running).toBe(0);
  });

  test('content that is open when it mounts does not fade in', () => {
    mount(row(true));
    expect(find('.content')?.className).not.toContain('fade-in-0');
  });
});
