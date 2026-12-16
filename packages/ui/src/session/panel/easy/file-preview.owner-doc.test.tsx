import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// Another session's .md file, mounted as the app mounts it (`ChatSidePanel` beside an Agent chat, with no share
// context; `FilePreviewDialog` elsewhere): the doc, read-only, and its links open files from that session's computer.
const browser = new Window({ url: 'http://localhost' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'MutationObserver', 'DOMParser', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'Range', 'DOMRect', 'NodeFilter', 'ShadowRoot', 'getComputedStyle', 'ClipboardEvent'] as const) {
  const value = key === 'window' ? browser : key === 'document' ? browser.document : key === 'getComputedStyle' ? browser.getComputedStyle.bind(browser) : browser[key];
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} }, configurable: true });

const flags: Record<string, boolean | undefined> = {};
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useFeatureFlag: (projectId: string | null | undefined, key: string) => ({ enabled: projectId ? flags[key] : undefined, isLoading: false }),
}));

// The owning session's computer: one synthetic file, read through that session's own source.
const OWNER = { projectId: 'p1', sessionId: 's2' };
const PATH = '/workspace/plans/launch.md';
const FILE = '# Launch plan\n\nSee [the notes](notes/other.md) and [the site](https://example.com).\n';
const read = { type: 'text' as const, content: FILE };
const owned: string[] = [];
const realSessionSource = await import('../../../files/runtime/session-file-source');
mock.module('../../../files/runtime/session-file-source', () => ({
  ...realSessionSource,
  useSessionFileSource: (owner: { sessionId: string }) => {
    owned.push(owner.sessionId);
    return {
      id: `session:${owner.sessionId}`,
      useFileContent: () => ({ data: read, isLoading: false, error: null, refetch: async () => ({ data: read }) }),
      useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
      download: async () => undefined,
      upload: async () => undefined,
    };
  },
}));

const { ChatSidePanel } = await import('../../../workspace/bots/chat-side-panel');
const { FilePreviewDialog } = await import('../../../files/file-preview-dialog');
const { TooltipProvider } = await import('../../../primitives/tooltip');
const { useFilePreviewStore } = await import('../../../internal/stores/file-preview-store');
const { registerChatSidePanel, useChatSidePanelStore } = await import('../../../internal/stores/chat-side-panel-store');

let root: Root | null = null;
let host: HTMLElement;
let unregister: (() => void) | null = null;
beforeEach(() => {
  owned.length = 0;
  useFilePreviewStore.setState({ isOpen: false, filePath: null, owner: null });
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  unregister?.();
  unregister = null;
  host.remove();
});

async function mount(flag: boolean, node: ReactNode) {
  flags.artifact_feature_flag = flag;
  const mounted = createRoot(host);
  root = mounted;
  await act(async () =>
    mounted.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
        <TooltipProvider>{node}</TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  // `immediatelyRender: false`: the doc's editor mounts after the first commit.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

/** The file beside an Agent chat, as the chat opens it: no share context, only its owner. */
const besideChat = (flag: boolean) => mount(flag, <ChatSidePanel target={{ kind: 'file', path: PATH, owner: OWNER }} />);

/** The doc viewer's editor (the dialog renders in a portal, so the whole document). */
const doc = () => document.querySelector<HTMLElement>('.ProseMirror');

async function click(element: Element | null | undefined) {
  if (!element) throw new Error('nothing to click');
  await act(async () => void element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })));
}

const tabs = () => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
const SIBLING = '/workspace/plans/notes/other.md';

describe("another session's .md file, beside an Agent chat or in the dialog", () => {
  test('flag on: the shared doc viewer, read-only: no Viewing/Editing toggle, no Save', async () => {
    await besideChat(true);
    expect(doc()?.querySelector('h1')?.textContent).toBe('Launch plan');
    expect(doc()?.getAttribute('contenteditable')).toBe('false');
    expect(tabs()).toEqual([]);
    expect(host.querySelector('button[title="Save (⌘S)"]')).toBeNull();
    expect(owned).toContain('s2');
  });

  test("a relative link opens the sibling file from the same session's computer, in the chat's panel", async () => {
    unregister = registerChatSidePanel();
    await besideChat(true);
    await click(doc()?.querySelector('a[href="notes/other.md"]'));
    expect(useChatSidePanelStore.getState().target).toEqual({ kind: 'file', path: SIBLING, owner: OWNER });
  });

  test("with no chat panel on screen, the sibling opens in the dialog, still from the same session's computer", async () => {
    await besideChat(true);
    await click(doc()?.querySelector('a[href="notes/other.md"]'));
    expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: SIBLING, owner: OWNER });
  });

  test("flag off: the light Markdown renderer as before; its relative link opens from the same session's computer too", async () => {
    await besideChat(false);
    expect(doc()).toBeNull();
    expect(host.querySelector('.kortix-markdown h1')?.textContent).toBe('Launch plan');
    await click([...host.querySelectorAll('.kortix-markdown button')].find((control) => control.textContent?.includes('the notes')));
    expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: SIBLING, owner: OWNER });
  });

  test("the dialog (no chat on screen): the doc, read-only, and a relative link opens the sibling from the same session's computer", async () => {
    useFilePreviewStore.setState({ isOpen: true, filePath: PATH, owner: OWNER });
    await mount(true, <FilePreviewDialog />);
    expect(doc()?.getAttribute('contenteditable')).toBe('false');
    expect(tabs()).toEqual([]);
    await click(doc()?.querySelector('a[href="notes/other.md"]'));
    expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: SIBLING, owner: OWNER });
  });
});
