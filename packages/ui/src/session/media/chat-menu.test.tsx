/** Right-click in a chat: what an image and a message offer, and when the browser keeps the click. */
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

const { ChatMenuArea, messageMenu } = await import('./chat-menu');

let copied = '';
let copiedHtml = '';
Object.defineProperty(win.navigator, 'clipboard', {
  configurable: true,
  value: {
    write: async ([item]: { getType(type: string): Promise<Blob> | Blob }[]) => {
      copied = await (await item!.getType('text/plain')).text();
      copiedHtml = await (await item!.getType('text/html')).text();
    },
    writeText: async (text: string) => {
      copied = text;
    },
  },
});
globals.ClipboardItem = class {
  constructor(private readonly data: Record<string, Promise<Blob> | Blob>) {}
  getType(type: string) {
    return this.data[type]!;
  }
};

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  copied = '';
  copiedHtml = '';
  win.document.body.innerHTML = '';
});

const box = (side: number) => () => ({ left: 0, top: 0, right: side, bottom: side, width: side, height: side }) as DOMRect;

/** Right-clicks `#target`; returns whether the page took the click. */
async function rightClick(node: React.ReactNode, side = 200): Promise<boolean> {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Container);
  await act(async () => root?.render(<ChatMenuArea>{node}</ChatMenuArea>));
  for (const image of win.document.querySelectorAll('img')) (image as unknown as { getBoundingClientRect: unknown }).getBoundingClientRect = box(side);
  const event = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
  await act(async () => {
    win.document.querySelector('#target')!.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, clientX: 10, clientY: 10 }));
    win.document.querySelector('#target')!.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return event.defaultPrevented;
}

const rows = () => [...win.document.querySelectorAll('[role="menuitem"]')].map((row) => row.textContent!.trim());
const IMAGE = ['Copy image', 'Save image'];
const SRC = 'blob:https://app.example.test/1';

const bubble = (inside: React.ReactNode, text = 'The **new** chart') => <div onContextMenuCapture={messageMenu(() => text)}>{inside}</div>;

describe('right-click on a message', () => {
  test('offers the two ways to copy it', async () => {
    expect(await rightClick(bubble(<p id="target">The new chart</p>))).toBe(true);
    expect(rows()).toEqual(['Copy message', 'Copy message as Markdown']);
  });

  for (const [row, text, html] of [
    ['Copy message', 'The new chart', '<p>The <strong>new</strong> chart</p>'],
    ['Copy message as Markdown', 'The **new** chart', ''],
  ] as const) {
    test(row, async () => {
      await rightClick(bubble(<p id="target">The new chart</p>));
      const item = [...win.document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent!.trim() === row)!;
      await act(async () => {
        (item as unknown as { click(): void }).click();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(copied).toBe(text);
      expect(copiedHtml).toBe(html);
    });
  }

  test('a link, a text field, and a message with no words keep the browser menu', async () => {
    for (const node of [
      bubble(<a id="target" href="/x">link</a>),
      bubble(<textarea id="target" />),
      bubble(<p id="target">x</p>, ' '),
    ]) {
      expect(await rightClick(node)).toBe(false);
      expect(rows()).toEqual([]);
      act(() => root?.unmount());
      win.document.body.innerHTML = '';
    }
  });
});

describe('right-click with words selected', () => {
  const select = (left: number) => {
    globals.window = Object.assign(Object.create(win), {
      getSelection: () => ({
        rangeCount: 1,
        toString: () => 'chart',
        removeAllRanges() {},
        getRangeAt: () => ({ getClientRects: () => [{ left, right: left + 50, top: 0, bottom: 20 }] }),
      }),
    });
  };
  afterEach(() => {
    globals.window = win;
  });

  test('on the words keeps the browser menu', async () => {
    select(0);
    expect(await rightClick(bubble(<p id="target">The new chart</p>))).toBe(false);
  });

  test('somewhere else on the page changes nothing', async () => {
    select(500);
    expect(await rightClick(bubble(<p id="target">The new chart</p>))).toBe(true);
  });
});

describe('right-click on an image', () => {
  test('offers the image only, in a message too', async () => {
    expect(await rightClick(bubble(<img id="target" src={SRC} alt="chart.png" />))).toBe(true);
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
