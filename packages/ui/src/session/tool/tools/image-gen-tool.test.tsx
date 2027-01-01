import { configureKortix, platformConfig, toolCallBlock } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ToolPart } from '../../../internal/session-types';
import { TooltipProvider } from '../../../primitives/tooltip';
import * as uiProvider from '../../../providers/ui-provider';
import { IntlTestProvider } from '../../../test-utils/intl';
import * as sdkReact from '@kortix/sdk/react';
import { fileCaptionKey, fileOwnerScope, useFilePreviewStore } from '../../../internal/stores/file-preview-store';
import { useKortixComputerStore } from '../../../internal/stores/kortix-computer-store';
import { ImageGenRunsContext, InTranscriptTurnContext, ReadOnlySessionContext, TurnLiveContext } from '../shared/infrastructure';
import { SessionIdsProvider } from '../../../providers/session-ids';
import type { MediaViewer } from '../../media/media-viewer';
import { ToolNavigationContext } from '../shared/infrastructure-preview';
import { ImageGenTool } from './image-gen-tool';

// The file read, as the card sees it: still loading by default.
let blob: { blobUrl: string | null; blob: Blob | null; isLoading: boolean; error: string | null } = {
  blobUrl: null, blob: null, isLoading: true, error: null,
};
mock.module('../../../files/runtime/hooks/use-binary-blob', () => ({ useBinaryBlob: () => blob }));

// The model picker's connect routing, as the card sees it: a project with the
// provider modal mounted. `opened` records the tab and provider the card opened.
const opened: [string, string | undefined][] = [];
let canConnectProvider = true;
/** `project.model.write` for the viewer. */
let canWriteProviders = true;
mock.module('../../models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({
    canConnectProvider,
    canWriteProviders,
    openConnectProvider: (tab: string, provider?: string) => opened.push([tab, provider]),
    modal: <div data-provider-modal="" />,
  }),
}));

// The session error banner's ChatGPT fix, as the card sees it (its own rules
// live in `chatGptActionApplies`, tested beside it).
mock.module('../../models/chatgpt-connection-button', () => ({
  ChatGptConnectionSlot: ({ action }: { action: string }) => <button data-chatgpt-slot={action}>ChatGPT {action}</button>,
}));

// The full view has its own tests (`media-viewer.test.tsx`), and its dialog needs a page at import: here, what it is given.
mock.module('../../media/media-viewer', () => ({
  MediaViewer: ({ items, openKey }: Parameters<typeof MediaViewer>[0]) => {
    const item = items.find(({ key }) => key === openKey);
    if (!item) return null;
    const draw = ({ src }: { src: string | null }) => <img src={src ?? undefined} alt="" />;
    return (
      <div role="dialog" data-names={items.map(({ name }) => name).join()}>
        {item.name}
        {typeof item.source === 'function' ? item.source(draw) : draw(item.source)}
        {item.onOpenInPanel ? <button aria-label="Open in right panel" onClick={item.onOpenInPanel} /> : null}
      </div>
    );
  },
}));

// Whose session this is: private to the viewer by default.
const VIEWER = 'user-viewer';
let sessionRow: { visibility: string; created_by: string } = { visibility: 'private', created_by: VIEWER };
let readOnly = false;
let embedded = false;
/** The ids name the session on screen, whose tools may navigate. */
let onScreen = false;
mock.module('@kortix/sdk/react', () => ({ ...sdkReact, useProjectSession: () => ({ data: sessionRow }) }));
mock.module('../../../providers/ui-provider', () => ({ ...uiProvider, useUiViewerId: () => VIEWER }));

/** The tool's batch output for the given images (`[path, size, prompt]`) and failed prompts. */
function batch(images: [string, string, string][], failed: { prompt: string; error: string }[] = [], model = 'codex/gpt-image-2') {
  return JSON.stringify({
    action: 'generate',
    model,
    provider: 'openai-codex',
    images: images.map(([path, size, prompt]) => ({ path, size, prompt })),
    ...(failed.length ? { failed } : {}),
  });
}
const FOX = '/workspace/output/images/fox.png';

// The embedded child's computer, as the backend serves it: its session row
// names its proxy, and its file at FOX holds the child's bytes.
const childReads: string[] = [];
/** The child's raw read: its bytes, or a readiness 503 while its computer is not ready. */
let childReady = true;
const previousConfig = platformConfig();
beforeAll(() => configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', fetch: async (input) => {
  const url = String(input);
  childReads.push(url);
  if (url.endsWith('/workspace-volume')) return Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
  if (url.includes('/sessions/ses_child')) return Response.json({ session_id: 'ses_child', sandbox_url: 'https://api.example.test/v1/p/child-box/8000' });
  if (!childReady && url.includes('/p/child-box/8000/file/')) return new Response('Sandbox not ready', { status: 503 });
  // A runaway reread loop stops here, so a test counts it instead of timing out.
  if (childReads.filter((read) => read.includes('/file/raw')).length > 5) return new Response('read cap', { status: 503 });
  if (url.includes('/p/child-box/8000/file/raw')) return new Response('CHILD BYTES');
  throw new Error(`Unexpected request: ${url}`);
} }));
afterAll(() => configureKortix(previousConfig));
const THREE = ['A fox in a shuttle', 'An owl in a shuttle', 'A hare in a shuttle'];
const count = (html: string, needle: string) => html.split(needle).length - 1;
/** Each tile's box in the rows, in px (560 wide: nothing is measured here). */
function boxesOf(html: string): { left: number; top: number; width: number; height: number }[] {
  return tilesOf(html).map(({ tag }) => {
    const px = (name: string) => Number(new RegExp(`(?:^|[";])${name}:([\\d.]+)`).exec(tag)?.[1] ?? 0);
    return { left: px('left'), top: px('top'), width: px('width'), height: px('height') };
  });
}
/** Every image whole: the box has the image's shape, the row stays in the line and no row is a strip of thumbnails. */
function expectWhole(html: string, ratios: number[]) {
  const boxes = boxesOf(html);
  expect(boxes).toHaveLength(ratios.length);
  boxes.forEach((box, i) => {
    expect(box.width / box.height).toBeCloseTo(ratios[i]!, 2);
    expect(box.left + box.width).toBeLessThanOrEqual(560.01);
    expect(box.height).toBeLessThanOrEqual(300 * 1.35 + 0.01);
  });
}
/**
 * The height a frame's inline style gives it in a `columnWidth` × `viewportHeight`
 * layout: its width is `min(100%, calc(60vh * r))` and its ratio `r` (R33).
 */
function heightAt(style: string, columnWidth: number, viewportHeight: number): number {
  const width = /width:min\(100%, calc\(60vh \* ([\d.]+)\)\)/.exec(style);
  const ratio = /aspect-ratio:([\d.]+)(?: \/ ([\d.]+))?/.exec(style);
  if (!width || !ratio) throw new Error(`no capped width or ratio in: ${style}`);
  const r = Number(ratio[1]) / Number(ratio[2] ?? 1);
  const w = Math.min(columnWidth, 0.6 * viewportHeight * Number(width[1]));
  return w / r;
}
const styleOf = (html: string, marker: string) => new RegExp(`${marker}[^>]*style="([^"]+)"`).exec(html)?.[1] ?? '';
/** Each tile's opening tag (its slot classes) and its markup up to the next tile. */
function tilesOf(html: string): { tag: string; body: string }[] {
  return html.split(/(?=<div[^>]*data-image-gen-tile=)/).slice(1).map((part) => ({ tag: part.slice(0, part.indexOf('>') + 1), body: part }));
}
/** The text a reader sees: markup and attributes (an image's `alt`) removed. */
const visibleText = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]*>/g, ' ');

function card(state: Record<string, unknown>, turn?: { live: boolean }): ReactElement {
  const call = toolCallBlock({
    type: 'tool',
    tool: 'image_gen',
    callID: 'call-img-1',
    state: { input: { action: 'generate', prompts: ['A paper-cutout fox'], aspect_ratio: '3:2' }, time: { start: Date.now() - 42_000 }, ...state },
  } as unknown as ToolPart);
  return (
    <IntlTestProvider locale="en" onError={() => {}}>
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <SessionIdsProvider projectId={embedded ? "proj_test" : undefined} sessionId={embedded ? "ses_child" : undefined}>
          <ToolNavigationContext.Provider value={!embedded || onScreen}>
          <ReadOnlySessionContext.Provider value={readOnly}>
          {turn ? (
            <InTranscriptTurnContext.Provider value>
              <TurnLiveContext.Provider value={turn.live}>
                <ImageGenTool call={call} />
              </TurnLiveContext.Provider>
            </InTranscriptTurnContext.Provider>
          ) : (
            <ImageGenTool call={call} />
          )}
          </ReadOnlySessionContext.Provider>
          </ToolNavigationContext.Provider>
          </SessionIdsProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>
  );
}

function render(state: Record<string, unknown>, turn?: { live: boolean }) {
  return renderToStaticMarkup(card(state, turn));
}

/** Mounts the card in a happy-dom document, hands it to `run`, then restores the globals. */
/** Presses the button named `label`, in the card or in the full view over the page. */
async function press(container: HTMLElement, label: string) {
  const button = container.ownerDocument.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`No button: ${label}`);
  await act(async () => button.click());
}
const openTile = (container: HTMLElement, prompt: string) => press(container, `Open full screen: ${prompt}`);
const openInPanel = (container: HTMLElement) => press(container, 'Open in right panel');

async function inDom(state: Record<string, unknown>, run: (container: HTMLElement) => Promise<void>) {
  const win = new Window();
  const globals: Record<string, unknown> = {
    window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
    Element: win.Element, Node: win.Node, MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    // The dot matrix's frame loop calls these bare (`dotmatrix-hooks.ts`).
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  const container = win.document.createElement('div') as unknown as HTMLElement;
  win.document.body.appendChild(container as unknown as Parameters<typeof win.document.body.appendChild>[0]);
  const root = createRoot(container);
  try {
    await act(async () => root.render(card(state)));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    // Stop happy-dom (its timers and frames) while `window` still exists, then
    // restore: a callback that ran after the restore threw "window is not defined".
    await win.happyDOM.abort();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/** The tile's image source once its bytes are in (the embedded child's read is async). */
async function drawnSrc(container: HTMLElement): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const src = container.querySelector('img')?.getAttribute('src');
    if (src) return src;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  throw new Error('The image never drew.');
}

describe('ImageGenTool', () => {
  test('generating holds the requested aspect with the busy line, elapsed time and the prompt', () => {
    const html = render({ status: 'running' });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aspect-ratio:3 / 2');
    expect(html).toContain('Generating image');
    expect(html).toContain('0:42');
    expect(html).toContain('role="status"'); // SessionDotMatrix
    expect(html).not.toContain('animate-spin');
  });

  test('a completed call loads the image file in the frame', () => {
    const html = render({ status: 'completed', output: batch([[FOX, '1536x1024', 'A paper-cutout fox']]) });
    expect(html).toContain('Loading image');
    expect(html).not.toContain('Generating image');
  });

  test('a three-prompt call shows three generating tiles, the busy glyph in each, one count and time', () => {
    const html = render({ status: 'running', input: { action: 'generate', prompts: THREE, aspect_ratio: '16:9' } });
    expect(tilesOf(html)).toHaveLength(3);
    expect(count(html, 'aria-busy="true"')).toBe(3);
    // The first tile names the batch and its time; the others carry the glyph alone.
    expect(count(html, 'Generating 3 images')).toBe(1);
    expect(count(html, '0:42')).toBe(1);
    expect(html).not.toContain('Generating image<');
    expect(render({ status: 'running', input: { action: 'edit', prompts: THREE.slice(0, 2) } })).toContain('Editing 2 images');
  });

  test('only the first generating frame is a status region; the other glyphs are hidden from assistive tech', async () => {
    await inDom({ status: 'running', input: { action: 'generate', prompts: THREE } }, async (container) => {
      const statuses = [...container.querySelectorAll('[role="status"]')];
      expect(statuses).toHaveLength(3);
      const exposed = statuses.filter((node) => !node.closest('[aria-hidden="true"]'));
      expect(exposed).toHaveLength(1);
      expect(exposed[0]!.parentElement?.textContent).toContain('Generating 3 images');
    });
  });

  test('several images keep their own shapes, side by side in rows', () => {
    const input = { action: 'generate', prompts: THREE, aspect_ratio: '3:2' };
    const output = batch([
      [FOX, '1024x1024', THREE[0]!],
      ['/workspace/output/images/owl.png', '1024x1536', THREE[1]!],
      ['/workspace/output/images/hare.png', '1536x1024', THREE[2]!],
    ]);
    // The delivered size gives the shape before the image decodes; while it generates, the requested one.
    expectWhole(render({ status: 'completed', input, output }), [1, 2 / 3, 1.5]);
    expectWhole(render({ status: 'running', input }), [1.5, 1.5, 1.5]);
  });

  test('a wide image after three tall ones is whole, in a row of its own', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: ['a', 'b', 'c', 'd'], aspect_ratio: '9:16' },
      output: batch([
        [FOX, '1008x1792', 'a'],
        ['/workspace/output/images/b.png', '1008x1792', 'b'],
        ['/workspace/output/images/c.png', '1008x1792', 'c'],
        ['/workspace/output/images/d.png', '1536x1024', 'd'],
      ]),
    });
    expectWhole(html, [9 / 16, 9 / 16, 9 / 16, 1.5]);
    const tops = boxesOf(html).map((box) => box.top);
    expect(new Set(tops.slice(0, 3)).size).toBe(1);
    expect(tops[3]).toBeGreaterThan(tops[0]!);
  });

  test('an image that says no size takes its shape once it decodes', async () => {
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      const output = batch([[FOX, 'auto', 'a'], ['/workspace/output/images/b.png', 'auto', 'b']]);
      await inDom({ status: 'completed', input: { action: 'generate', prompts: ['a', 'b'], aspect_ratio: '1:1' }, output }, async (container) => {
        const shape = () => {
          const box = container.querySelector<HTMLElement>('[data-image-gen-tile="0"]')!.style;
          return parseFloat(box.width) / parseFloat(box.height);
        };
        expect(shape()).toBeCloseTo(1, 2);
        const image = container.querySelector('img')!;
        Object.defineProperties(image, { naturalWidth: { value: 1600 }, naturalHeight: { value: 900 } });
        await act(async () => image.dispatchEvent(new (container.ownerDocument.defaultView as unknown as Window).Event('load') as unknown as Event));
        expect(shape()).toBeCloseTo(16 / 9, 2);
      });
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('a lone 9:16 at a 720×480 viewport is at most 288 px tall', () => {
    // 60vh of 480 px is 288 px. The frame narrows to keep its ratio, never crops or letterboxes.
    const tall = render({ status: 'running', input: { action: 'generate', prompts: ['a'], aspect_ratio: '9:16' } });
    expect(heightAt(styleOf(tall, 'aria-busy="true"'), 720, 480)).toBeLessThanOrEqual(288);
    expect(heightAt(styleOf(tall, 'aria-busy="true"'), 720, 480)).toBeCloseTo(288);
    // Wide enough to fit, it keeps the column width.
    const wide = render({ status: 'running', input: { action: 'generate', prompts: ['a'], aspect_ratio: '16:9' } });
    expect(heightAt(styleOf(wide, 'aria-busy="true"'), 360, 480)).toBeCloseTo(360 / (16 / 9));
  });

  test('the tile button names its full-screen action in the viewer\'s language', () => {
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      const html = render({ status: 'completed', input: { action: 'generate', prompts: ['a fox'] }, output: batch([[FOX, '1024x1024', 'a fox']]) });
      expect(html).toContain('aria-label="Open full screen: a fox"');
      const legacy = render({ status: 'completed', input: {}, output: JSON.stringify({ path: FOX }) });
      expect(legacy).toContain('aria-label="Open full screen"');
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('a failed tile keeps its slot', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: THREE, aspect_ratio: '16:9' },
      output: batch(
        [
          [FOX, '1024x1024', THREE[0]!],
          ['/workspace/output/images/hare.png', '1024x1536', THREE[2]!],
        ],
        [{ prompt: THREE[1]!, error: 'Image generation failed (500): Upstream error.' }],
      ),
    });
    const tiles = tilesOf(html);
    expectWhole(html, [1, 16 / 9, 2 / 3]);
    expect(tiles[1]!.body).toContain('Upstream error.');
    expect(tiles[2]!.body).not.toContain('Upstream error.');
  });

  test('no action toolbar renders at rest', () => {
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      for (const html of [
        render({ status: 'completed', output: batch([[FOX, '1024x1024', 'a']]) }),
        render({ status: 'completed', input: { action: 'generate', prompts: ['a', 'b'] }, output: batch([[FOX, '1024x1024', 'a'], ['/workspace/output/images/b.png', '1024x1024', 'b']]) }),
      ]) {
        expect(html).not.toContain('Preview<');
        expect(html).not.toContain('aria-label="Refresh"');
        expect(html).not.toContain('aria-label="Full screen"');
        // The one corner hint shows on hover only.
        expect(html).toMatch(/data-image-gen-expand=""[^>]*class="[^"]*opacity-0[^"]*group-hover:opacity-100/);
        // The hint is a child of the image's own box, not of the full-width
        // row: a tall image narrows the box, and the hint stays on its corner.
        expect(html).toMatch(/<div aria-busy="false" class="[^"]*\bgroup\b[^"]*"[^>]*><button[^>]*><img[^>]*\/?><\/button><span data-image-gen-expand=""/);
      }
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('clicking a tile opens the full view of every image of the run, and never the panel', async () => {
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      const output = batch([[FOX, '1024x1024', 'a fox'], ['/workspace/output/images/b.png', '1024x1024', 'b owl']]);
      await inDom({ status: 'completed', input: { action: 'generate', prompts: ['a fox', 'b owl'] }, output }, async (container) => {
        await openTile(container, 'a fox');
        const view = container.ownerDocument.querySelector('[role="dialog"]');
        expect(view?.textContent).toContain('fox.png');
        expect(view?.getAttribute('data-names')).toBe('fox.png,b.png');
        expect(view?.querySelector('img')?.getAttribute('src')).toBe('blob:fox');
        expect(useFilePreviewStore.getState().filePath).toBeNull();
      });
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('the file of a session on screen without its own panel opens from that session, not from the Drive', async () => {
    const previous = useKortixComputerStore.getState();
    embedded = onScreen = true;
    useKortixComputerStore.setState({ _activeProjectSessionId: 'ses_child' });
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      await inDom({ status: 'completed', output: batch([[FOX, '1024x1024', 'a fox']]) }, async (container) => {
        await openTile(container, 'a fox');
        await openInPanel(container);
      });
      expect(useFilePreviewStore.getState()).toMatchObject({ filePath: FOX, owner: { projectId: 'proj_test', sessionId: 'ses_child' } });
    } finally {
      embedded = onScreen = false;
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
      useFilePreviewStore.setState({ captions: {} });
      useKortixComputerStore.setState(previous);
      useFilePreviewStore.getState().closePreview();
    }
  });

  test('an embedded child image opens its own file while tool navigation is disabled', async () => {
    const previous = useKortixComputerStore.getState();
    embedded = true;
    useKortixComputerStore.setState({ _activeProjectSessionId: 'ses_parent' });
    try {
      await inDom({ status: 'completed', output: batch([[FOX, '1024x1024', 'a fox']]) }, async (container) => {
        await drawnSrc(container);
        await openTile(container, 'a fox');
        await openInPanel(container);
      });
      expect(useFilePreviewStore.getState()).toMatchObject({ filePath: FOX, owner: { projectId: 'proj_test', sessionId: 'ses_child' } });
      // The child's caption keys under the child, never the parent's caption at the same path.
      const captions = useFilePreviewStore.getState().captions;
      expect(captions[fileCaptionKey(FOX, fileOwnerScope({ projectId: 'proj_test', sessionId: 'ses_child' }))]).toMatchObject({ text: 'a fox' });
      expect(captions[fileCaptionKey(FOX)]).toBeUndefined();
    } finally {
      embedded = false;
      useFilePreviewStore.setState({ captions: {} });
      useKortixComputerStore.setState(previous);
      useFilePreviewStore.getState().closePreview();
    }
  });

  test('an embedded child image draws its own bytes, never the active runtime file at the same path', async () => {
    // The active (parent) computer has a different file at the same path.
    blob = { blobUrl: null, blob: new Blob(['PARENT BYTES']), isLoading: false, error: null };
    const previous = useKortixComputerStore.getState();
    embedded = true;
    useKortixComputerStore.setState({ _activeProjectSessionId: 'ses_parent' });
    childReads.length = 0;
    try {
      await inDom({ status: 'completed', output: batch([[FOX, '1024x1024', 'a fox']]) }, async (container) => {
        expect(await (await fetch(await drawnSrc(container))).text()).toBe('CHILD BYTES');
      });
      expect(childReads.some((url) => url.includes('/p/child-box/8000/file/raw'))).toBe(true);
    } finally {
      embedded = false;
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
      useKortixComputerStore.setState(previous);
    }
  });

  test('an embedded child image whose computer is not ready offers Try again, which draws its bytes', async () => {
    const previous = useKortixComputerStore.getState();
    embedded = true;
    childReady = false;
    useKortixComputerStore.setState({ _activeProjectSessionId: 'ses_parent' });
    try {
      await inDom({ status: 'completed', output: batch([[FOX, '1024x1024', 'a fox']]) }, async (container) => {
        let retry: HTMLButtonElement | undefined;
        for (let i = 0; i < 20 && !retry; i++) {
          await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
          retry = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Try again');
        }
        expect(container.textContent).toContain('Image unavailable');
        if (!retry) throw new Error('No Try again for a child computer that is not ready.');
        childReady = true;
        const button = retry;
        await act(async () => button.click());
        expect(await (await fetch(await drawnSrc(container))).text()).toBe('CHILD BYTES');
      });
    } finally {
      embedded = false;
      childReady = true;
      useKortixComputerStore.setState(previous);
    }
  });

  test('an embedded child image whose bytes differ from the output digest is read again once, not forever', async () => {
    const previous = useKortixComputerStore.getState();
    embedded = true;
    useKortixComputerStore.setState({ _activeProjectSessionId: 'ses_parent' });
    childReads.length = 0;
    // The file was rewritten after the tool hashed it: the output names older bytes.
    const output = JSON.stringify({ action: 'generate', model: 'codex/gpt-image-2', provider: 'openai-codex', images: [{ path: FOX, size: '1024x1024', prompt: 'a fox', sha256: '0'.repeat(64) }] });
    try {
      await inDom({ status: 'completed', output }, async (container) => {
        expect(await (await fetch(await drawnSrc(container))).text()).toBe('CHILD BYTES');
        for (let i = 0; i < 20; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      });
      expect(childReads.filter((url) => url.includes('/p/child-box/8000/file/raw')).length).toBe(2);
    } finally {
      embedded = false;
      useKortixComputerStore.setState(previous);
    }
  });

  test('a main-session image still draws the active runtime file and reads no session source', async () => {
    blob = { blobUrl: null, blob: new Blob(['ACTIVE BYTES']), isLoading: false, error: null };
    childReads.length = 0;
    try {
      await inDom({ status: 'completed', output: batch([[FOX, '1024x1024', 'a fox']]) }, async (container) => {
        expect(await (await fetch(await drawnSrc(container))).text()).toBe('ACTIVE BYTES');
      });
      expect(childReads).toEqual([]);
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('the card renders no prompt or model text', () => {
    const prompts = ['A fox in a shuttle', 'An owl in a shuttle'];
    const states = [
      render({ status: 'running', input: { action: 'generate', prompts } }),
      render({ status: 'running', input: { action: 'generate', prompts: [prompts[0]] } }),
      render({
        status: 'completed',
        input: { action: 'generate', prompts },
        output: batch([[FOX, '1024x1024', prompts[0]!]], [{ prompt: prompts[1]!, error: 'Image generation failed (500): Upstream error.' }], 'google/gemini-2.5-flash-image'),
      }),
      render({ status: 'error', input: { action: 'generate', prompts }, error: 'Image generation failed (500): Upstream error.' }),
      render({ status: 'error', input: { action: 'generate', prompts }, error: 'The operation was aborted.' }),
    ];
    for (const html of states) {
      const text = visibleText(html);
      for (const prompt of prompts) expect(text).not.toContain(prompt);
      expect(text).not.toContain('gemini');
      expect(html).not.toContain('font-mono');
    }
  });

  test('opening an image in the panel passes its prompt and model', async () => {
    blob = { blobUrl: 'blob:fox', blob: null, isLoading: false, error: null };
    try {
      const output = batch([[FOX, '1024x1024', 'A fox in a shuttle']], [], 'codex/gpt-image-2');
      await inDom({ status: 'completed', input: { action: 'generate', prompts: ['A fox in a shuttle'] }, output }, async (container) => {
        await openTile(container, 'A fox in a shuttle');
        await openInPanel(container);
      });
      expect(useFilePreviewStore.getState().filePath).toBe(FOX);
      expect(useFilePreviewStore.getState().captions['output/images/fox.png']).toEqual({ text: 'A fox in a shuttle', model: 'codex/gpt-image-2' });
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
      useFilePreviewStore.setState({ isOpen: false, filePath: null, lineNumber: undefined, captions: {} });
    }
  });

  test('a batch with one failure shows two images and one error', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: THREE, aspect_ratio: '1:1' },
      output: batch(
        [
          [FOX, '1024x1024', THREE[0]!],
          ['/workspace/output/images/hare.jpg', '1536x1024', THREE[2]!],
        ],
        [{ prompt: THREE[1]!, error: 'Image generation failed (400): The request was refused. Change the prompt, then retry. [content_policy]' }],
      ),
    });
    expect(tilesOf(html)).toHaveLength(3);
    expect(count(html, 'The request was refused.')).toBe(1);
    expect(html).toContain('Change the prompt, then retry.');
    expect(html).not.toContain('content_policy');
  });

  test('a failed frame with a ChatGPT code offers the ChatGPT reconnect for its card', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: ['a', 'b'] },
      output: batch([[FOX, '1024x1024', 'a']], [{ prompt: 'b', error: 'Image generation failed (401): The ChatGPT login expired. Reconnect ChatGPT in Models, then retry. [provider_reauth_required]' }]),
    });
    expect(count(html, 'data-chatgpt-slot="reconnect"')).toBe(1);
    expect(html).not.toContain('Connect model');
    expect(html).toContain('The ChatGPT login expired.');
  });

  test('two failed frames that need a connection show the action once for the card', () => {
    const unavailable = 'Image generation failed (400): No image model is available for this project. Connect ChatGPT, or add an OpenAI, Google, xAI or OpenRouter key in project settings. [image_model_unavailable]';
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: ['a', 'b', 'c'] },
      output: batch([[FOX, '1024x1024', 'a']], [{ prompt: 'b', error: unavailable }, { prompt: 'c', error: unavailable }]),
    });
    expect(count(html, 'No image model is available for this project.')).toBe(2);
    expect(count(html, 'Connect model')).toBe(1);
  });

  test('a ready grid frame whose file is still loading shows its loading state', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompts: ['a', 'b'] },
      output: batch([[FOX, '1024x1024', 'a'], ['/workspace/output/images/b.png', '1024x1024', 'b']]),
    });
    expect(count(html, 'aria-busy="true"')).toBe(2);
    expect(count(html, 'Loading image')).toBe(2);
    expect(count(html, 'role="status"')).toBe(2);
  });

  test('legacy single path output still renders', () => {
    const html = render({
      status: 'completed',
      input: { action: 'generate', prompt: 'A paper-cutout fox', size: '1536x1024' },
      output: JSON.stringify({ path: FOX, action: 'generate', size: '1254x836', model: 'gpt-image-2' }),
    });
    expect(html).toContain('Loading image');
    expect(html).toContain('aspect-ratio:3 / 2');
  });

  test('a failure shows the gateway message and suggestion', () => {
    const html = render({ status: 'error', error: 'Image limit reached. Try again in 2 hours.' });
    expect(html).toContain('Image limit reached.');
    expect(html).toContain('Try again in 2 hours.');
    expect(html).not.toContain('aria-busy');
  });

  test('a stopped call says Stopped with no sheen', () => {
    const html = render({ status: 'error', error: 'The operation was aborted.' });
    expect(html).toContain('Stopped');
    expect(html).not.toContain('aria-busy');
    expect(html).not.toContain('Generating image');
  });

  const COMPLETED = { status: 'completed', output: batch([[FOX, '1536x1024', 'A paper-cutout fox']]) };

  test('a waking sandbox (readiness 503) keeps the card loading, not failed', () => {
    blob = { blobUrl: null, blob: null, isLoading: false, error: 'Sandbox not ready (503): the sandbox is starting' };
    try {
      const html = render(COMPLETED);
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('Loading image');
      expect(html).not.toContain('Sandbox not ready');
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('a runtime-not-ready error keeps the tile loading', () => {
    // An older session whose sandbox is stopped: the runtime URL is not pinned yet.
    blob = { blobUrl: null, blob: null, isLoading: false, error: '[kortix-runtime] Server URL not ready — sandbox is still loading' };
    try {
      for (const html of [render(COMPLETED), render({ status: 'completed', input: { prompts: THREE }, output: batch(THREE.map((p, i) => [`/workspace/output/images/${i}.png`, '1024x1024', p])) })]) {
        expect(html).toContain('aria-busy="true"');
        expect(html).toContain('Loading image');
        expect(html).not.toContain('Server URL not ready');
        expect(html).not.toContain('kortix-runtime');
        expect(html).not.toContain('Image unavailable');
      }
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  // Replaces "a real read error is shown in the frame" (R38, Jay 2026-10-28): a tile never shows raw error text.
  test('a real load failure shows Image unavailable with retry, never the raw message', () => {
    blob = { blobUrl: null, blob: null, isLoading: false, error: 'Failed to read file (500): internal stack detail' };
    try {
      const html = render(COMPLETED);
      expect(html).toContain('Image unavailable');
      expect(html).toMatch(/<button[^>]*>Try again<\/button>/);
      expect(html).not.toContain('internal stack detail');
      expect(html).not.toContain('aria-busy="true"');
    } finally {
      blob = { blobUrl: null, blob: null, isLoading: true, error: null };
    }
  });

  test('a path the file API cannot read shows the path, not an endless loading frame', () => {
    const html = render({ status: 'completed', output: batch([['C:\\images\\fox.png', '1024x1024', 'A paper-cutout fox']]) });
    expect(html).toContain('fox.png');
    expect(html).not.toContain('Loading image');
  });

  test('a rate limit names the reset time in words, never the raw seconds or the code', () => {
    const html = render({
      status: 'error',
      error: 'Image generation failed (429): The ChatGPT image limit is reached. Wait for the limit to reset, then retry. Retry after 7200 s. [image_rate_limited]',
    });
    expect(html).toContain('The ChatGPT image limit is reached.');
    expect(html).toContain('Try again in 2 hours.');
    expect(html).not.toContain('7200');
    expect(html).not.toContain('image_rate_limited');
  });

  test('a JPEG loads in the frame like a PNG, at its delivered ratio', () => {
    const html = render({
      status: 'completed',
      output: batch([['/workspace/output/images/fox.jpg', '1344x768', 'A paper-cutout fox']], [], 'google/gemini-2.5-flash-image'),
    });
    expect(html).toContain('Loading image');
    expect(html).toContain('aspect-ratio:7 / 4');
  });

  const UNAVAILABLE = {
    status: 'error',
    error:
      'Image generation failed (400): No image model is available for this project. Connect ChatGPT, or add an OpenAI, Google, xAI or OpenRouter key in project settings. [image_model_unavailable]',
  };

  test('image_model_unavailable shows Connect model, which opens the project model settings on Providers', async () => {
    opened.length = 0;
    await inDom(UNAVAILABLE, async (container) => {
      expect(container.textContent).toContain('No image model is available for this project.');
      expect(container.textContent).toContain('Connect ChatGPT, or add an OpenAI, Google, xAI or OpenRouter key in project settings.');
      expect(container.textContent).not.toContain('image_model_unavailable');
      expect(container.querySelector('[data-provider-modal]')).not.toBeNull();
      const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Connect model');
      expect(button).toBeDefined();
      await act(async () => button?.click());
    });
    expect(opened).toEqual([['providers', undefined]]);
  });

  test('a Google key refusal opens Google in the project Providers panel', async () => {
    opened.length = 0;
    await inDom({ status: 'error', error: 'Image generation failed (400): No google API key is connected for this project. [provider:google] [provider_not_connected]' }, async (container) => {
      const button = [...container.querySelectorAll('button')].find((item) => item.textContent === 'Open Google in Models');
      expect(button).toBeDefined();
      await act(async () => button?.click());
    });
    expect(opened).toEqual([['providers', 'google']]);
  });

  const NOT_CONNECTED = 'Image generation failed (400): Connect Codex to use this model. Connect your ChatGPT account in Models, then retry. [provider_not_connected]';
  const REAUTH = 'Image generation failed (401): The ChatGPT login expired. Reconnect ChatGPT in Models, then retry. [provider_reauth_required]';

  test('the ChatGPT codes use the session error banner\'s ChatGPT fix, not Connect model', () => {
    const notConnected = render({ status: 'error', error: NOT_CONNECTED });
    expect(notConnected).toContain('data-chatgpt-slot="connect"');
    expect(notConnected).not.toContain('Connect model');
    const reauth = render({ status: 'error', error: REAUTH });
    expect(reauth).toContain('data-chatgpt-slot="reconnect"');
    expect(reauth).not.toContain('Connect model');
  });

  test('the ChatGPT fix shows only when ChatGPT failed; another provider\'s key failure shows Connect model (R37)', () => {
    const refused = (provider: string, code: string) =>
      render({ status: 'error', error: `Image generation failed (401): ${provider} refused the credential. Check the ${provider} key in project settings, then retry. [provider:${provider}] [${code}]` });
    for (const provider of ['openai', 'google', 'xai', 'openrouter']) {
      for (const code of ['provider_reauth_required', 'provider_not_connected']) {
        const html = refused(provider, code);
        expect(html).not.toContain('data-chatgpt-slot');
        expect(count(html, ' in Models')).toBe(1);
      }
    }
    expect(refused('openai-codex', 'provider_reauth_required')).toContain('data-chatgpt-slot="reconnect"');
    expect(refused('openai-codex', 'provider_not_connected')).toContain('data-chatgpt-slot="connect"');
    expect(refused('openai-codex', 'provider_not_connected')).not.toContain('Connect model');
    // A text from before the provider token: ChatGPT only when it names ChatGPT or Codex.
    const legacyKey = render({ status: 'error', error: 'Image generation failed (401): openai refused the credential. Check the openai key in project settings, then retry. [provider_reauth_required]' });
    expect(legacyKey).not.toContain('data-chatgpt-slot');
    expect(count(legacyKey, 'Connect model')).toBe(1);
  });

  test('a read-only view offers no fix at all', () => {
    readOnly = true;
    try {
      for (const error of [NOT_CONNECTED, REAUTH, UNAVAILABLE.error]) {
        const html = render({ status: 'error', error });
        expect(html).not.toContain('data-chatgpt-slot');
        expect(html).not.toContain('Connect model');
      }
    } finally {
      readOnly = false;
    }
  });

  test('Connect model is hidden in a shared session and for a member without project.model.write', () => {
    sessionRow = { visibility: 'project', created_by: VIEWER };
    try {
      expect(render(UNAVAILABLE)).not.toContain('Connect model');
    } finally {
      sessionRow = { visibility: 'private', created_by: VIEWER };
    }
    sessionRow = { visibility: 'private', created_by: 'another-member' };
    try {
      expect(render(UNAVAILABLE)).not.toContain('Connect model');
    } finally {
      sessionRow = { visibility: 'private', created_by: VIEWER };
    }
    canWriteProviders = false;
    try {
      const html = render(UNAVAILABLE);
      expect(html).toContain('No image model is available for this project.');
      expect(html).not.toContain('Connect model');
    } finally {
      canWriteProviders = true;
    }
  });

  test('a refusal a connection cannot fix, or a viewer without model settings, shows no Connect model', () => {
    expect(render({ status: 'error', error: 'Image generation failed (400): gpt-6 cannot make images. [not_an_image_model]' })).not.toContain('Connect model');
    canConnectProvider = false;
    try {
      const html = render(UNAVAILABLE);
      expect(html).toContain('No image model is available for this project.');
      expect(html).not.toContain('Connect model');
    } finally {
      canConnectProvider = true;
    }
  });

  test('an open call on a turn that ended is stopped; on a live turn it is generating', () => {
    expect(render({ status: 'running' }, { live: false })).toContain('Stopped');
    expect(render({ status: 'running' }, { live: true })).toContain('Generating image');
    // Outside a transcript turn the call's own status decides.
    expect(render({ status: 'running' })).toContain('Generating image');
  });
});

describe('one grid per turn (R38)', () => {
  /** One image_gen call of `n` prompts, running, or completed with every image in. */
  function genCall(id: string, n: number, done = false, ratio = '1:1', prompts = Array.from({ length: n }, (_, i) => `${id} prompt ${i}`)) {
    return toolCallBlock({
      type: 'tool',
      tool: 'image_gen',
      callID: id,
      id,
      state: {
        status: done ? 'completed' : 'running',
        input: { action: 'generate', prompts, aspect_ratio: ratio },
        ...(done && { output: batch(prompts.map((prompt, i) => [`/workspace/output/images/${id}-${i}.png`, '1024x1024', prompt])) }),
        time: { start: Date.now() - 5_000 },
      },
    } as unknown as ToolPart);
  }
  function imageCall(id: string, state: ToolPart['state']) {
    return toolCallBlock({ type: 'tool', tool: 'image_gen', callID: id, id, sessionID: 'ses_test', messageID: 'msg_test', state });
  }
  function refusedCall(id: string, model: string, error: string) {
    return imageCall(id, { status: 'error', input: { model, prompts: ['a cube', 'a sphere'], aspect_ratio: '2:3' }, error, time: { start: 1, end: 2 } });
  }
  function completedCall(id: string, input: Record<string, unknown>, output: string) {
    return imageCall(id, { status: 'completed', input, output, title: '', metadata: {}, time: { start: 1, end: 2 } });
  }

  /** The run's first call, drawn in a live turn with the run in context. */
  function renderRun(calls: ReturnType<typeof genCall>[]) {
    const runs = new Map(calls.map((one) => [one.id, calls]));
    return renderToStaticMarkup(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={new QueryClient()}>
          <InTranscriptTurnContext.Provider value>
            <TurnLiveContext.Provider value>
              <ImageGenRunsContext.Provider value={runs}>
                <ImageGenTool call={calls[0]!} />
              </ImageGenRunsContext.Provider>
            </TurnLiveContext.Provider>
          </InTranscriptTurnContext.Provider>
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  }
  const GOOGLE_ERROR = 'Image generation failed (400): No google API key is connected for this project. Add a google API key in project settings, then retry. [provider:google] [provider_not_connected]';
  const GOOGLE_KEY = refusedCall('google', 'google/gemini-2.5-flash-image', GOOGLE_ERROR);

  test('failed image requests stay compact, and only the request missing a key offers setup', () => {
    const codex = refusedCall('codex', 'codex/gpt-image-2', 'Image generation failed (403): {"detail":"Forbidden"} Retry, or check the ChatGPT connection in project settings. [provider:openai-codex] [image_upstream_error]');
    const html = renderRun([codex, GOOGLE_KEY]);
    expect(tilesOf(html)).toHaveLength(0);
    expect(count(html, 'Forbidden')).toBe(1);
    expect(count(html, 'No google API key is connected')).toBe(1);
    expect(html).toMatch(/No google API key is connected[^<]*<\/span>.*Open Google in Models/);
    expect(count(html, 'Open Google in Models')).toBe(1);
    expect(renderRun([codex])).not.toContain('Google');
    for (const prior of [[codex], [GOOGLE_KEY], [codex, GOOGLE_KEY]]) {
      const retried = renderRun([...prior, genCall('retry', 2, true, '2:3', ['a cube', 'a sphere'])]);
      expect(retried).toContain('Loading image');
      expect(retried).not.toContain('Forbidden');
      expect(retried).not.toContain('Open Google in Models');
    }
    expect(renderRun([GOOGLE_KEY, genCall('unrelated', 1, true)])).toContain('Open Google in Models');
    expect(renderRun([genCall('delivered', 2, true, '2:3', ['a cube', 'a sphere']), GOOGLE_KEY])).toContain('Open Google in Models');
    expect(renderRun([GOOGLE_KEY, genCall('other-size', 2, true, '1:1', ['a cube', 'a sphere'])])).toContain('Open Google in Models');
  });

  test('a retry clears a refusal when the tool trims the prompt before delivery', () => {
    const input = { prompts: ['  a cube\n'] };
    const failed = imageCall('failed', { status: 'error', input, error: GOOGLE_ERROR, time: { start: 1, end: 2 } });
    const retry = completedCall('retry', input, batch([[FOX, '1024x1024', 'a cube']]));
    const html = renderRun([failed, retry]);
    expect(count(html, 'Loading image')).toBe(1);
    expect(html).not.toContain('Open Google in Models');
  });

  test('retrying a failed image from a partial batch clears that failure and keeps the other results', () => {
    const partial = completedCall('partial', { aspect_ratio: '1:1', prompts: ['a fox', 'a cube', 'a sphere'] }, batch(
      [[FOX, '1024x1024', 'a fox']],
      [{ prompt: 'a cube', error: GOOGLE_ERROR }, { prompt: 'a sphere', error: 'The request was refused.' }],
    ));
    const retried = renderRun([partial, genCall('retry', 1, true, '1:1', ['a cube'])]);
    expect(tilesOf(retried)).toHaveLength(3);
    expect(count(retried, 'Loading image')).toBe(2);
    expect(retried).toContain('The request was refused.');
    expect(retried).not.toContain('Open Google in Models');
  });

  test('one successful image clears only one of two failures for identical prompts in a batch', () => {
    const failed = imageCall('failed', { status: 'error', input: { aspect_ratio: '1:1', prompts: ['a cube', 'a cube'] }, error: GOOGLE_ERROR, time: { start: 1, end: 2 } });
    const retry = genCall('retry', 1, true, '1:1', ['a cube']);
    const html = renderRun([failed, retry]);
    expect(tilesOf(html)).toHaveLength(2);
    expect(count(html, 'Open Google in Models')).toBe(1);
  });

  test('an edit success supersedes a failure only for the same ordered references', () => {
    const prompts = ['make it blue'];
    const reference_images = ['/workspace/a.png', '/workspace/b.png'];
    const input = { action: 'edit', prompts, reference_images };
    const denied = imageCall('denied', { status: 'error', input, error: GOOGLE_ERROR, time: { start: 1, end: 2 } });
    const output = batch([[FOX, '1024x1024', 'make it blue']]);
    const success = (references: string[]) => completedCall('retry', { ...input, reference_images: references }, output);
    expect(renderRun([denied, success([...reference_images].reverse())])).toContain('Open Google in Models');
    expect(renderRun([denied, success(['/workspace/c.png'])])).toContain('Open Google in Models');
    expect(renderRun([denied, success(reference_images)])).not.toContain('Open Google in Models');
    // The tool resolves each path from /workspace, so these spell the same two files.
    expect(renderRun([denied, success(['a.png', './b.png'])])).not.toContain('Open Google in Models');
    expect(renderRun([denied, success(['output/../a.png', '/workspace//b.png'])])).not.toContain('Open Google in Models');
    expect(renderRun([denied, success(['./b.png', 'a.png'])])).toContain('Open Google in Models');
    // An absolute path outside /workspace is another file.
    expect(renderRun([denied, success(['/a.png', '/b.png'])])).toContain('Open Google in Models');
  });

  test('a Google setup action does not hide a different ChatGPT recovery action', () => {
    const codex = refusedCall('codex', 'codex/gpt-image-2', 'Image generation failed (401): The ChatGPT login expired. [provider:openai-codex] [provider_reauth_required]');
    const html = renderRun([GOOGLE_KEY, codex]);
    expect(count(html, 'Open Google in Models')).toBe(1);
    expect(count(html, 'data-chatgpt-slot="reconnect"')).toBe(1);
  });

  test('two consecutive image_gen calls render one grid of five', () => {
    const html = renderRun([genCall('space', 3, true), genCall('apples', 2)]);
    expectWhole(html, [1, 1, 1, 1, 1]);
    // The generating call keeps its own busy line in its first tile; the done call's images load.
    expect(count(html, 'Generating 2 images')).toBe(1);
    expect(count(html, 'aria-busy="true"')).toBe(5);
  });

  test('ten portrait images are whole, in rows that fill the line', () => {
    const html = renderRun([genCall('a', 3, false, '9:16'), genCall('b', 2, false, '9:16'), genCall('c', 3, false, '9:16'), genCall('d', 2, false, '9:16')]);
    expectWhole(html, Array(10).fill(9 / 16));
    expect(new Set(boxesOf(html).map((box) => box.top)).size).toBe(3);
  });

  test('a call the image cap refused draws nothing: no slot in the grid, no card alone', () => {
    const refused = (id: string, n: number, scope = 'turn') =>
      toolCallBlock({
        type: 'tool',
        tool: 'image_gen',
        callID: id,
        id,
        state: {
          status: 'error',
          input: { prompts: Array.from({ length: n }, (_, i) => `${id} ${i}`), aspect_ratio: '9:16' },
          error: `Image limit for this ${scope} reached (10 images; 10 used, ${n} asked).`,
          time: { start: 1 },
        },
      } as unknown as ToolPart);
    // The prod turn: 3 + 2 + 3 + 2 images, then two calls the turn cap refused.
    const html = renderRun([
      genCall('a', 3, false, '9:16'),
      genCall('b', 2, false, '9:16'),
      genCall('c', 3, false, '9:16'),
      genCall('d', 2, false, '9:16'),
      refused('e', 3),
      refused('f', 2),
    ]);
    expect(tilesOf(html)).toHaveLength(10);
    expect(html).not.toContain('Image limit');
    // Alone, or a run of refused calls only: no markup at all.
    expect(renderRun([refused('e', 3)])).toBe('');
    expect(renderRun([refused('e', 3), refused('f', 2, 'session')])).toBe('');
  });

  test('a failed call in a run keeps one slot per prompt', () => {
    const failed = toolCallBlock({
      type: 'tool',
      tool: 'image_gen',
      callID: 'f',
      id: 'f',
      state: { status: 'error', input: { prompts: ['x', 'y'] }, error: 'Image generation failed (500): Upstream error.', time: { start: 1 } },
    } as unknown as ToolPart);
    const html = renderRun([genCall('a', 3), failed]);
    expect(tilesOf(html)).toHaveLength(5);
    expect(tilesOf(html).slice(3).every((tile) => tile.body.includes('Upstream error.'))).toBe(true);
  });
});
