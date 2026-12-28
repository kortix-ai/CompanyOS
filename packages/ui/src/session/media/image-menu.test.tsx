/** Right-click an image: what the menu offers, and when it leaves the click alone. */
import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900, url: 'https://app.example.test/' });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const { ImageMenuArea, messageOfImage } = await import('./image-menu');

let copied = '';
Object.defineProperty(win.navigator, 'clipboard', {
  configurable: true,
  value: {
    write: async ([item]: { getType(type: string): Promise<Blob> }[]) => {
      copied = await (await item!.getType('text/plain')).text();
    },
    writeText: async (text: string) => {
      copied = text;
    },
  },
});
globals.ClipboardItem = class {
  constructor(private readonly data: Record<string, Promise<Blob>>) {}
  getType(type: string) {
    return this.data[type]!;
  }
};

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  copied = '';
  win.document.body.innerHTML = '';
});

const box = (side: number) => () => ({ left: 0, top: 0, right: side, bottom: side, width: side, height: side }) as DOMRect;

/** Right-clicks `#target`; returns whether the page took the click. */
async function rightClick(node: React.ReactNode, side = 200): Promise<boolean> {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Container);
  await act(async () => root?.render(<ImageMenuArea>{node}</ImageMenuArea>));
  for (const image of win.document.querySelectorAll('img')) (image as unknown as { getBoundingClientRect: unknown }).getBoundingClientRect = box(side);
  const event = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
  await act(async () => {
    win.document.querySelector('#target')!.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return event.defaultPrevented;
}

const rows = () => [...win.document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent!.trim());
const IMAGE = ['Copy image', 'Save image'];
const SRC = 'blob:https://app.example.test/1';

describe('right-click on an image', () => {
  test('in a message: the image, then the message', async () => {
    expect(
      await rightClick(
        <div onContextMenuCapture={messageOfImage(() => 'The **new** chart')}>
          <img id="target" src={SRC} alt="chart.png" />
        </div>,
      ),
    ).toBe(true);
    expect(rows()).toEqual([...IMAGE, 'Copy message as Markdown', 'Copy message as raw text']);
  });

  for (const [row, text] of [
    ['Copy message as Markdown', 'The **new** chart'],
    ['Copy message as raw text', 'The new chart'],
  ] as const) {
    test(row, async () => {
      await rightClick(
        <div onContextMenuCapture={messageOfImage(() => 'The **new** chart')}>
          <img id="target" src={SRC} alt="" />
        </div>,
      );
      const item = [...win.document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent!.includes(row))!;
      await act(async () => {
        (item as unknown as { click(): void }).click();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(copied).toBe(text);
    });
  }

  test('outside a message, or in one with no words: the image only', async () => {
    await rightClick(
      <div onContextMenuCapture={messageOfImage(() => ' ')}>
        <img id="target" src={SRC} alt="" />
      </div>,
    );
    expect(rows()).toEqual(IMAGE);
  });

  test('on the button that holds the image', async () => {
    expect(await rightClick(<button id="target" type="button"><img src={SRC} alt="" /></button>)).toBe(true);
    expect(rows()).toEqual(IMAGE);
  });
});

describe('the browser keeps its own menu', () => {
  test('on text, on a link, on an icon and on an image of another site', async () => {
    const cases: { node: React.ReactNode; side?: number }[] = [
      { node: <p id="target">words</p> },
      { node: <a href="/x"><img id="target" src={SRC} alt="" /></a> },
      { node: <img id="target" src={SRC} alt="" />, side: 20 },
      { node: <img id="target" src="https://images.example.org/cat.png" alt="" /> },
    ];
    for (const { node, side } of cases) {
      expect(await rightClick(node, side)).toBe(false);
      expect(rows()).toEqual([]);
      act(() => root?.unmount());
      win.document.body.innerHTML = '';
    }
  });

  test('and a menu that already answered keeps the click', async () => {
    await rightClick(<div onContextMenu={(event) => event.preventDefault()}><img id="target" src={SRC} alt="" /></div>);
    expect(rows()).toEqual([]);
  });
});
