import { afterEach, expect, test } from 'bun:test';
import type { XlsxCellRange, XlsxViewerController } from '@extend-ai/react-xlsx';
import { Window, type HTMLButtonElement, type HTMLElement } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import enMessages from '../../../../translations/en.json';

const win = new Window({ url: 'http://localhost', width: 1440, height: 900 });
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true });
for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'DocumentFragment', 'MutationObserver', 'Event', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, name, { value: Reflect.get(win, name), configurable: true, writable: true });
}
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { SheetToolbar } = await import('./sheet-toolbar');

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  win.document.body.replaceChildren();
});

const range = (r1: number, c1: number, r2: number, c2: number): XlsxCellRange => ({
  start: { row: r1, col: c1 },
  end: { row: r2, col: c2 },
});

const LINE = { style: 'thin', color: { colorType: 'rgb', hex: '1F2328' } };

/** Borders → Outside on `ranges`: one entry per controller call, each patch as `row,col:sides` in call order. */
async function outsideBorders(ranges: XlsxCellRange[], options: { used?: [row: number, col: number]; activeCell?: { row: number; col: number } } = {}) {
  const calls: string[][] = [];
  const [maxUsedRow, maxUsedCol] = options.used ?? [999, 999];
  const controller = {
    activeCell: options.activeCell ?? null,
    activeSheet: { maxUsedRow, maxUsedCol, mergedRanges: [] },
    selection: ranges[0] ?? null,
    selectionRanges: ranges,
    revision: 0,
    getActiveWorksheet: () => null,
    setCellStyles: (updates: Parameters<XlsxViewerController['setCellStyles']>[0]) => {
      calls.push(
        updates.map(({ cell, style }) => {
          expect(Object.keys(style)).toEqual(['border']);
          const sides = Object.entries(style.border ?? {});
          for (const [, line] of sides) expect(line as unknown).toEqual(LINE);
          return `${cell.row},${cell.col}:${sides.map(([side]) => side).join('+')}`;
        }),
      );
    },
    setRangeStyle: () => {
      throw new Error('an outside border styles cells, never the whole range');
    },
  } as unknown as XlsxViewerController;
  const host = win.document.createElement('div');
  win.document.body.append(host);
  root = createRoot(host as unknown as Element);
  await act(async () =>
    root!.render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={enMessages}>
        <TooltipProvider>
          <SheetToolbar controller={controller} format="xlsx" askOpen={false} onAskOpen={() => {}} chatOpen />
        </TooltipProvider>
      </NextIntlClientProvider>,
    ),
  );
  const labels = enMessages.artifacts.sheet;
  await act(async () => win.document.querySelector<HTMLButtonElement>(`button[aria-label="${labels.borders}"]`)!.click());
  const items = [...win.document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  await act(async () => items.find((item) => item.textContent === labels.bordersOuter)!.click());
  return calls;
}

test('one cell takes all four sides in one patch', async () => {
  expect(await outsideBorders([range(2, 3, 2, 3)])).toEqual([['2,3:top+bottom+left+right']]);
});

test('with no selected range, the active cell takes them', async () => {
  expect(await outsideBorders([], { activeCell: { row: 4, col: 1 } })).toEqual([['4,1:top+bottom+left+right']]);
});

test('a single row', async () => {
  expect(await outsideBorders([range(1, 1, 1, 3)])).toEqual([
    ['1,1:top+bottom+left', '1,2:top+bottom', '1,3:top+bottom+right'],
  ]);
});

test('a single column', async () => {
  expect(await outsideBorders([range(1, 1, 3, 1)])).toEqual([
    ['1,1:top+left+right', '2,1:left+right', '3,1:bottom+left+right'],
  ]);
});

test('a tall rectangle is patched row by row, and its interior is left alone', async () => {
  expect(await outsideBorders([range(1, 1, 5, 3)])).toEqual([
    [
      '1,1:top+left', '1,2:top', '1,3:top+right',
      '2,1:left', '2,3:right',
      '3,1:left', '3,3:right',
      '4,1:left', '4,3:right',
      '5,1:bottom+left', '5,2:bottom', '5,3:bottom+right',
    ],
  ]);
});

test('a wide rectangle skips every interior column', async () => {
  expect(await outsideBorders([range(1, 1, 3, 5)])).toEqual([
    [
      '1,1:top+left', '1,2:top', '1,3:top', '1,4:top', '1,5:top+right',
      '2,1:left', '2,5:right',
      '3,1:bottom+left', '3,2:bottom', '3,3:bottom', '3,4:bottom', '3,5:bottom+right',
    ],
  ]);
});

test('two rows or two columns have no interior', async () => {
  expect(await outsideBorders([range(0, 0, 1, 1)])).toEqual([
    ['0,0:top+left', '0,1:top+right', '1,0:bottom+left', '1,1:bottom+right'],
  ]);
});

test('each selected range is one controller call, in selection order', async () => {
  expect(await outsideBorders([range(5, 5, 5, 5), range(0, 0, 0, 1)])).toEqual([
    ['5,5:top+bottom+left+right'],
    ['0,0:top+bottom+left', '0,1:top+bottom+right'],
  ]);
});

test('a whole-column selection stops at the used cells', async () => {
  expect(await outsideBorders([range(0, 1, 1_048_575, 1)], { used: [2, 4] })).toEqual([
    ['0,1:top+left+right', '1,1:left+right', '2,1:bottom+left+right'],
  ]);
});

test('a 100 × 100 selection patches its 396 edge cells', async () => {
  const [patches] = await outsideBorders([range(0, 0, 99, 99)]);
  expect(patches).toHaveLength(396);
  expect(new Set(patches).size).toBe(396);
});
