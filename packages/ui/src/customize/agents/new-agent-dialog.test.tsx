import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// KRTX-5852: New agent (kortix_v2_ux) creates the agent and opens its own chat.
// No My Kortix session stands between the name and the agent.

const win = new Window({ url: 'https://example.test/' });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'NodeFilter', 'MutationObserver', 'Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : Reflect.get(win, key),
  });
}

const { createRoot } = await import('react-dom/client');
const { defaultUiNavigation, UiProvider } = await import('../../providers/ui-provider');
const { NewAgentDialog } = await import('./new-agent-dialog');
const { QuickAgentDialog } = await import('./quick-agent-dialog');

const PROJECT = 'synthetic-project';
const pushes: string[] = [];
const navigation = { ...defaultUiNavigation, useRouter: () => ({ ...defaultUiNavigation.useRouter(), push: (href: string) => pushes.push(href) }) };

/** The network boundary. `create` answers each `POST /bots` in turn, once `held` resolves. */
const requests: string[] = [];
function serve(create: { status: number; body: unknown }[], held: Promise<void> = Promise.resolve()) {
  configureKortix({
    backendUrl: 'http://backend.test/v1',
    getToken: async () => 'synthetic-token',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const call = `${(init?.method ?? 'GET').toUpperCase()} ${url.pathname.replace('/v1', '')}`;
      requests.push(init?.body ? `${call} ${String(init.body)}` : call);
      if (call === `GET /workspaces/${PROJECT}`) return Response.json({ project_id: PROJECT, experimental: { kortix_v2_ux: true } });
      if (call === `POST /workspaces/${PROJECT}/bots`) {
        const answer = create.shift() ?? { status: 500, body: { error: 'unexpected' } };
        await held;
        return Response.json(answer.body, { status: answer.status });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    },
  });
}

let root: Root | undefined;
let open = true;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  requests.length = 0;
  pushes.length = 0;
  open = true;
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  configureKortix({ backendUrl: '', getToken: async () => null });
  void win.happyDOM.close();
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

async function mount(dialog: 'new' | 'quick') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const props = { projectId: PROJECT, open: true, onOpenChange: (next: boolean) => void (open = next) };
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <UiProvider navigation={navigation}>{dialog === 'new' ? <NewAgentDialog {...props} /> : <QuickAgentDialog {...props} />}</UiProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}

const nameField = () => {
  const input = document.querySelector('input');
  if (!input) throw new Error('Expected the name field');
  return input;
};

async function typeName(text: string) {
  const input = nameField();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  const form = document.querySelector('form');
  if (!form) throw new Error('Expected the create form');
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  await settle();
}

const BOT = { bot_id: 'market-scan', project_id: PROJECT, name: 'Market Scan', builtin: false };
const creates = () => requests.filter((r) => r.startsWith(`POST /workspaces/${PROJECT}/bots`));
const sessionCalls = () => requests.filter((r) => r.includes('/sessions'));

describe('New agent with kortix_v2_ux on', () => {
  test('Create makes the agent once and opens its chat; no session is created', async () => {
    let answer = () => {};
    serve([{ status: 201, body: BOT }], new Promise((resolve) => (answer = resolve)));
    await mount('new');
    await typeName('Market Scan');
    // A second click while the create runs sends nothing.
    await submit();
    await submit();
    await act(async () => answer());
    await settle();
    expect(creates()).toEqual([`POST /workspaces/${PROJECT}/bots {"name":"Market Scan"}`]);
    expect(sessionCalls()).toEqual([]);
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
    expect(open).toBe(false);
  });

  test('Cancel creates nothing and opens nothing', async () => {
    serve([]);
    await mount('new');
    await typeName('Market Scan');
    const cancel = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel');
    await act(async () => cancel?.click());
    expect(open).toBe(false);
    expect(creates()).toEqual([]);
    expect(pushes).toEqual([]);
  });

  test('a failed create keeps the dialog and the name; the retry opens the one agent it made', async () => {
    serve([
      { status: 500, body: { error: 'internal', message: 'The config write failed.' } },
      { status: 201, body: BOT },
    ]);
    await mount('new');
    await typeName('Market Scan');
    await submit();
    expect(open).toBe(true);
    expect(nameField().value).toBe('Market Scan');
    expect(pushes).toEqual([]);
    await submit();
    expect(creates()).toHaveLength(2);
    expect(sessionCalls()).toEqual([]);
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
  });

  // The Agents page and both sidebar lists mount the one-field dialog directly.
  test('the one-field dialog opens the new chat by itself, for every caller', async () => {
    serve([{ status: 201, body: BOT }]);
    await mount('quick');
    await typeName('Market Scan');
    await submit();
    expect(pushes).toEqual([`/workspaces/${PROJECT}/agent/market-scan`]);
  });
});
