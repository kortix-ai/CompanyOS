import { afterEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, Activity, useState } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import type { SessionChatInputProps } from './composer';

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

mock.module('../models/use-model-connection-gate', () => ({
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
  projectProviderModalTab: (tab: string) => tab,
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');
const { writeDraft } = await import('./draft/composer-draft-store');

const VIEWER = 'synthetic-viewer';
const PROJECT = 'synthetic-project';
const SCOPE: import('./draft/composer-draft').DraftScope = { kind: 'project', projectId: PROJECT };

const DRAFT = 'Synthetic unsent text';
// Stable, as the chat passes them: the view returns without a new editor handle.
const CHAT: SessionChatInputProps = {
  onSend: async () => {},
  models: [],
  selectedModel: { providerID: 'synthetic', modelID: 'synthetic-model' },
  projectId: PROJECT,
  draftScope: SCOPE,
};

let root: Root | null = null;
afterEach(async () => act(async () => root?.unmount()));

const text = () => document.querySelector('[role="textbox"]')?.textContent;

// The session layout keeps chats mounted in an `<Activity>`. Hiding one destroys
// its editor; showing it runs the question lock's effect again, on that editor.
test.each([
  ['answered after coming back', [{ shown: true, asking: true }, { shown: true, asking: false }]],
  ['answered on coming back', [{ shown: true, asking: false }]],
  ['answered while hidden', [{ shown: false, asking: false }, { shown: true, asking: false }]],
])('leaving a chat with an open question keeps the unsent draft: %s', async (_case, views) => {
  localStorage.clear();
  writeDraft(SCOPE, {
    v: 1,
    u: VIEWER,
    doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: DRAFT }] }] },
    files: [],
    uploads: [],
  });
  let setView: (view: { shown: boolean; asking: boolean }) => void = () => {};
  function Layout() {
    const [view, set] = useState({ shown: true, asking: false });
    setView = set;
    return (
      <Activity mode={view.shown ? 'visible' : 'hidden'}>
        <Composer {...CHAT} lockForQuestion={view.asking} />
      </Activity>
    );
  }
  const settle = async (change: () => void) => {
    await act(async () => change());
    // Tiptap destroys the editor of a hidden view 1 ms later.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const app = createRoot(document.body.appendChild(document.createElement('div')));
  root = app;
  await settle(() =>
    app.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <TestUiHost viewerId={VIEWER}>
          <QueryClientProvider client={queryClient}>
            <TooltipProvider>
              <Layout />
            </TooltipProvider>
          </QueryClientProvider>
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  expect(text()).toBe(DRAFT);
  await settle(() => setView({ shown: true, asking: true }));
  expect(text()).toBe('');
  await settle(() => setView({ shown: false, asking: true }));
  for (const view of views) {
    await settle(() => setView(view));
    if (view.shown) expect(text()).toBe(view.asking ? '' : DRAFT);
  }
});
