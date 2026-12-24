/**
 * The files of a patch and of a search open one by one (KRTX-6049). Opening a file used to close
 * the open one above it, so the row the reader clicked moved up from under the pointer. Each row
 * says whether it is open (`aria-expanded`), which is what `useAutoScroll` holds it still by.
 */
import { describe, expect, test } from 'bun:test';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1280, height: 900 });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) Reflect.set(globalThis, key, Reflect.get(win, key));
}

const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { toolCallBlock } = await import('@kortix/sdk');
const { TooltipProvider } = await import('../../../primitives/tooltip');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { ApplyPatchTool } = await import('./apply-patch-tool');
const { InlineGrepResults } = await import('../shared/file-list');

async function rowsOf(node: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => {
    createRoot(host).render(
      <IntlTestProvider>
        <TooltipProvider>{node}</TooltipProvider>
      </IntlTestProvider>,
    );
  });
  const row = (name: string) =>
    [...host.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
      (el) => el.textContent?.includes(name) && el.querySelector('svg') && !el.textContent.includes('2 files'),
    );
  return {
    click: (name: string) => act(async () => row(name)?.click()),
    open: (name: string) => row(name)?.getAttribute('aria-expanded'),
  };
}

async function opensOneByOne(rows: Awaited<ReturnType<typeof rowsOf>>) {
  expect([rows.open('one.ts'), rows.open('two.ts')]).toEqual(['false', 'false']);
  await rows.click('one.ts');
  await rows.click('two.ts');
  expect([rows.open('one.ts'), rows.open('two.ts')]).toEqual(['true', 'true']);
  await rows.click('one.ts');
  expect([rows.open('one.ts'), rows.open('two.ts')]).toEqual(['false', 'true']);
}

describe('opening a file leaves the others as they are', () => {
  test('in a patch', async () => {
    const file = (name: string) => `*** Update File: src/${name}\n@@\n-const a = 0;\n+const a = 1;`;
    const call = toolCallBlock({
      id: 'p1',
      sessionID: 's',
      messageID: 'm',
      type: 'tool',
      tool: 'apply_patch',
      callID: 'c1',
      state: {
        status: 'completed',
        input: { patchText: ['*** Begin Patch', file('one.ts'), file('two.ts'), '*** End Patch'].join('\n') },
        output: 'ok',
        title: 'apply_patch',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    });
    await opensOneByOne(await rowsOf(<ApplyPatchTool call={call} sessionId="s" defaultOpen />));
  });

  test('in search results', async () => {
    const group = (filePath: string) => ({ filePath, matches: [{ line: 1, content: 'const a = 1;' }] });
    await opensOneByOne(
      await rowsOf(
        <InlineGrepResults
          groups={[group('src/one.ts'), group('src/two.ts')]}
          onFileClick={() => {}}
          toDisplayPath={(path) => path}
        />,
      ),
    );
  });
});
