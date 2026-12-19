import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act, Activity, Profiler, startTransition } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

/**
 * KRTX-5864: a kept session view (`<Activity>`, apps/web `sessions/layout.tsx`)
 * is hidden and shown again on a warm switch. A state update scheduled while
 * React commits that switch (a layout effect, a ref callback, a class
 * `componentDidMount`) is a sync-lane update: React then runs every passive
 * effect of the commit and a second render before the browser paints. The
 * Profiler reports such a render as `nested-update`. The view below holds the
 * session layout's resizable panel group, a menu trigger and the composer, all
 * real; only the model gate is stubbed.
 */
mock.module('../session/models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({
    canConnectProvider: true,
    canWriteProviders: true,
    openConnectProvider: () => {},
    openUpgrade: () => {},
    modal: null,
    hasSelectableModels: true,
    isSelectableModel: () => true,
    showUpgradeOption: false,
  }),
  projectProviderModalTab: (tab: string) => (tab === 'models' ? 'models' : 'providers'),
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

// Bun resolves the package's `node` export: a server build whose layout effects
// do nothing. The app bundles the `browser` build, which registers panels in them.
const panelsBrowserBuild = await import(
  Bun.resolveSync('react-resizable-panels', import.meta.dir).replace(
    /[^/]+$/,
    'react-resizable-panels.browser.development.js',
  )
);
mock.module('react-resizable-panels', () => panelsBrowserBuild);

const { IntlTestProvider } = await import('../test-utils/intl');
const { TestUiHost } = await import('../test-utils/ui-host');
const { TooltipProvider } = await import('../primitives/tooltip');
const { Button } = await import('../primitives/button');
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } = await import(
  '../primitives/dropdown-menu'
);
const { ResizableHandle, ResizablePanel, ResizablePanelGroup } = await import('../primitives/resizable');
const { Composer } = await import('../session/composer/composer');

type Editor = import('@tiptap/core').Editor;

const MODEL = { providerID: 'synthetic', modelID: 'synthetic-model' };

let root: Root | null = null;
let container: HTMLDivElement | null = null;
/** `nested-update` renders, per part of the view. */
let nested: string[] = [];

const onRender: React.ProfilerOnRenderCallback = (id, phase) => {
  if (phase === 'nested-update') nested.push(id);
};

function View() {
  return (
    <Profiler id="panel-group" onRender={onRender}>
      <ResizablePanelGroup direction="horizontal">
        <ResizablePanel defaultSize={100} minSize={30}>
          <Profiler id="menu" onRender={onRender}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button>Synthetic menu</Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem>Synthetic item</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Profiler>
          <Profiler id="composer" onRender={onRender}>
            <Composer onSend={async () => {}} models={[]} selectedModel={MODEL} projectId="synthetic-project" />
          </Profiler>
        </ResizablePanel>
        <ResizableHandle />
        <ResizablePanel defaultSize={0} minSize={0} collapsible />
      </ResizablePanelGroup>
    </Profiler>
  );
}

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 20)));
const editor = () => document.querySelector<HTMLElement>('[role="textbox"]');
const isEditor = (value: unknown): value is Editor =>
  typeof value === 'object' && value !== null && 'commands' in value;
/** The live TipTap editor: TipTap keeps itself on its DOM node. */
function tiptap(): Editor {
  const value: unknown = Reflect.get(editor() ?? {}, 'editor');
  if (!isEditor(value)) throw new Error('The composer editor is not mounted');
  return value;
}

/** The app around a kept view; `visible` is the view's `<Activity>` mode. */
function tree(client: QueryClient, visible: boolean) {
  return (
    <IntlTestProvider locale="en" onError={() => {}}>
      <TestUiHost viewerId="synthetic-viewer">
        <QueryClientProvider client={client}>
          <TooltipProvider>
            {/* The outer Profiler sees updates scheduled inside the view while it hides:
                React renders a hidden subtree later, so the inner ones do not. */}
            <Profiler id="view" onRender={onRender}>
              <Activity mode={visible ? 'visible' : 'hidden'}>
                <View />
              </Activity>
            </Profiler>
          </TooltipProvider>
        </QueryClientProvider>
      </TestUiHost>
    </IntlTestProvider>
  );
}

let client = new QueryClient();

async function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const created = root;
  act(() => created.render(tree(client, true)));
  // The composer builds its editor in an effect.
  for (let i = 0; i < 30 && !editor(); i++) await settle();
}

/** Hides or shows the view in a transition, as a navigation does. */
async function toggle(visible: boolean) {
  nested = [];
  await act(async () => startTransition(() => root?.render(tree(client, visible))));
  await settle();
  return nested;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
});

describe('a kept session view hidden and shown again', () => {
  test('schedules no update while React commits the hide or the reveal', async () => {
    await mount();
    expect(editor()).not.toBeNull();
    expect(await toggle(false)).toEqual([]);
    expect(await toggle(true)).toEqual([]);
    // A second round: the first reveal must not leave work for the next one.
    expect(await toggle(false)).toEqual([]);
    expect(await toggle(true)).toEqual([]);
  });

  test('keeps the composer editor and its text through the hide', async () => {
    await mount();
    const before = editor();
    const kept = tiptap();
    await act(async () => {
      kept.commands.insertContent('Synthetic unsent draft');
    });
    await toggle(false);
    // Hidden longer than TipTap's own destroy delay (1 ms): the editor is still the same one.
    await settle();
    await toggle(true);
    expect(editor()).toBe(before);
    expect(kept.isDestroyed).toBe(false);
    expect(editor()?.textContent).toBe('Synthetic unsent draft');
  });

  test('destroys the editor when its view unmounts', async () => {
    await mount();
    const gone = tiptap();
    act(() => root?.unmount());
    root = null;
    await settle();
    expect(gone.isDestroyed).toBe(true);
  });

  test('destroys the editor of a view dropped while hidden, once another composer mounts', async () => {
    await mount();
    const dropped = tiptap();
    await toggle(false);
    // A hidden tree that unmounts runs no cleanup (the layout dropping a kept view).
    act(() => root?.unmount());
    container?.remove();
    expect(dropped.isDestroyed).toBe(false);
    await mount();
    expect(dropped.isDestroyed).toBe(true);
    expect(tiptap().isDestroyed).toBe(false);
  });
});
