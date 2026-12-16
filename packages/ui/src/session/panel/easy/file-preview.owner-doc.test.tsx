import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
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

async function open(flag: boolean) {
  flags.artifact_feature_flag = flag;
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
        <TooltipProvider>
          <ChatSidePanel target={{ kind: 'file', path: PATH, owner: OWNER }} />
        </TooltipProvider>
      </QueryClientProvider>,
    ),
  );
  // `immediatelyRender: false`: the doc's editor mounts after the first commit.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  return host.querySelector('.ProseMirror') as HTMLElement | null;
}

async function click(link: Element) {
  await act(async () => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })));
}

const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);

describe("another session's .md file, beside an Agent chat or in the dialog", () => {
  test('flag on: the shared doc viewer, read-only: no Viewing/Editing toggle, no Save', async () => {
    const editor = await open(true);
    expect(editor).not.toBeNull();
    expect(editor!.querySelector('h1')?.textContent).toBe('Launch plan');
    expect(editor!.getAttribute('contenteditable')).toBe('false');
    expect(tabs()).toEqual([]);
    expect(host.querySelector('button[title="Save (⌘S)"]')).toBeNull();
    expect(owned).toContain('s2');
  });

  test("a relative link opens the sibling file from the same session's computer, in the chat's panel", async () => {
    unregister = registerChatSidePanel();
    const editor = (await open(true))!;
    await click(editor.querySelector('a[href="notes/other.md"]')!);
    expect(useChatSidePanelStore.getState().target).toEqual({ kind: 'file', path: '/workspace/plans/notes/other.md', owner: OWNER });
  });

  test("with no chat panel on screen, the sibling opens in the dialog, still from the same session's computer", async () => {
    const editor = (await open(true))!;
    await click(editor.querySelector('a[href="notes/other.md"]')!);
    expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: '/workspace/plans/notes/other.md', owner: OWNER });
  });

  test('flag off: unchanged, the light Markdown renderer', async () => {
    expect(await open(false)).toBeNull();
    expect(host.querySelector('.kortix-markdown h1')?.textContent).toBe('Launch plan');
  });

  test("the dialog (no chat on screen): the doc, read-only, and a relative link opens the sibling from the same session's computer", async () => {
    flags.artifact_feature_flag = true;
    useFilePreviewStore.setState({ isOpen: true, filePath: PATH, owner: OWNER });
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
          <TooltipProvider>
            <FilePreviewDialog />
          </TooltipProvider>
        </QueryClientProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const editor = document.querySelector('.ProseMirror')!;
    expect(editor.getAttribute('contenteditable')).toBe('false');
    expect(document.querySelectorAll('[role="tab"]').length).toBe(0);
    await click(editor.querySelector('a[href="notes/other.md"]')!);
    expect(useFilePreviewStore.getState()).toMatchObject({ isOpen: true, filePath: '/workspace/plans/notes/other.md', owner: OWNER });
  });
});
