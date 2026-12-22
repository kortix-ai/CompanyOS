import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';

import type { MemoryStore, MemoryStoreEntry, MemoryStorePage, MemoryStorePageInput } from '@kortix/sdk';

const browser = new Window({ url: 'http://localhost' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser,
  document: browser.document,
  navigator: browser.navigator,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

const entry = (name: string, extra: Partial<MemoryStoreEntry> = {}): MemoryStoreEntry => ({
  name,
  description: `About ${name}`,
  type: 'note',
  title: name.replace(/-/g, ' '),
  pin: false,
  status: 'current',
  updated_by: 'Ada',
  updated_at: '2026-12-21T10:00:00.000Z',
  path: `/Project/Memory/${name}.md`,
  ...extra,
});

// Synthetic stores: the wiki holds two pages (one pinned), each agent one, the viewer none.
const INDEX: Record<string, MemoryStoreEntry[]> = {
  'workspace:': [entry('older-page', { updated_at: '2026-12-22T00:00:00.000Z' }), entry('trunk-branch', { pin: true, type: 'decision' })],
  'agent:engineering': [entry('deploy-gotcha', { type: 'gotcha', path: '/Project/Memory/agents/engineering/deploy-gotcha.md' })],
  'agent:sales': [],
  'me:': [],
};
const calls: { list: string[]; saves: { store: MemoryStore; name: string; input: MemoryStorePageInput; agent?: string }[]; deletes: unknown[][] } = {
  list: [],
  saves: [],
  deletes: [],
};
let saveError: Error | null = null;

const sdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...sdk,
  listMemoryStore: async (_p: string, store: MemoryStore, agent?: string) => {
    calls.list.push(`${store}:${agent ?? ''}`);
    return { entries: INDEX[`${store}:${agent ?? ''}`] ?? [], can_write: true, folder: '/Project/Memory', truncated: false };
  },
  getMemoryStorePage: async (_p: string, store: MemoryStore, name: string, agent?: string): Promise<MemoryStorePage> => {
    const found = INDEX[`${store}:${agent ?? ''}`]?.find((item) => item.name === name);
    if (!found) throw new Error('memory_not_found');
    return { ...found, body: `Body of ${name}.`, etag: `etag-${name}`, sources: [{ url: 'https://example.com/spec' }] };
  },
  saveMemoryStorePage: async (_p: string, store: MemoryStore, name: string, input: MemoryStorePageInput, agent?: string) => {
    calls.saves.push({ store, name, input, agent });
    if (saveError) throw saveError;
    return { ...entry(name), ...input, etag: 'etag-next', sources: input.sources ?? [] };
  },
  deleteMemoryStorePage: async (...args: unknown[]) => {
    calls.deletes.push(args.slice(1));
  },
  listMemoryStorePageHistory: async () => ({ versions: [] }),
}));
let flagOn = true;
const react = await import('@kortix/sdk/react');
const agents = [{ name: 'engineering' }, { name: 'sales' }];
mock.module('@kortix/sdk/react', () => ({
  ...react,
  useFeatureFlag: () => ({ enabled: flagOn, isLoading: false }),
  useVisibleAgents: () => agents,
  useRuntimeAgents: () => ({ data: agents, isLoading: false }),
}));
mock.module('./memory-view', () => ({ MemoryView: () => <p>v1 memory view</p> }));
mock.module('../../primitives/confirm-dialog', () => ({
  ConfirmDialog: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
    open ? (
      <button type="button" onClick={onConfirm}>
        confirm delete
      </button>
    ) : null,
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { CompanyMemoryPage } = await import('./company-memory-page');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { defaultUiMessages } = await import('../../i18n');

const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
afterEach(async () => {
  await act(async () => root.render(null));
  calls.list.length = 0;
  calls.saves.length = 0;
  calls.deletes.length = 0;
  saveError = null;
  flagOn = true;
});
afterAll(async () => {
  await act(async () => root.unmount());
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** The host with a live query string: `router.replace` moves it, as Next's router does. */
function Host({ initial, children }: { initial: string; children: ReactNode }) {
  const [search, setSearch] = useState(initial);
  const router = { push() {}, replace: (href: string) => setSearch(href.split('?')[1] ?? ''), prefetch() {}, back() {} };
  return (
    <TestUiHost params={{ id: 'p-1' }} pathname="/workspaces/p-1/memory" searchParams={search} router={router}>
      {children}
    </TestUiHost>
  );
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
};
async function render(search = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider locale="en" messages={defaultUiMessages} onError={() => {}}>
          <Host initial={search}>
            <CompanyMemoryPage projectId="p-1" />
          </Host>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  return client;
}
const text = () => host.textContent ?? '';
const button = (label: string) => {
  const found = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label);
  if (!found) throw new Error(`no button "${label}" in: ${text().slice(0, 400)}`);
  return found;
};
const click = async (label: string) => {
  await act(async () => button(label).click());
  await settle();
};

test('memory_v2 off: the v1 page renders and no store is read', async () => {
  flagOn = false;
  await render();
  expect(text()).toContain('v1 memory view');
  expect(text()).not.toContain('Only me');
  expect(calls.list).toEqual([]);
});

test('Wiki: the honest subtitle, who can see it, and the index pinned first', async () => {
  await render();
  expect(text()).toContain('Agents see this index on every turn and open the pages they need.');
  expect(text()).not.toContain('before every reply');
  expect(text()).toContain('Everyone in this workspace can read the wiki.');
  expect(calls.list).toEqual(['workspace:']);
  const rows = Array.from(host.querySelectorAll('nav li')).map((li) => li.textContent);
  expect(rows[0]).toContain('trunk branch');
  expect(rows[0]).toContain('Decision');
  expect(rows[1]).toContain('older page');
});

test('Agents: one section per workspace agent, each reading its own store', async () => {
  await render('store=agent');
  expect(calls.list.sort()).toEqual(['agent:engineering', 'agent:sales']);
  expect(text()).toContain('Each agent sees only its own index.');
  expect(text()).toContain('deploy gotcha');
  expect(text()).toContain('No pages yet.');
});

test('Only me: says agents see it only for the viewer', async () => {
  await render('store=me');
  expect(calls.list).toEqual(['me:']);
  expect(text()).toContain('Only you can see these.');
});

test('a page shows its metadata rows; Edit saves by name with the etag it started from', async () => {
  await render('page=trunk-branch');
  expect(text()).toContain('About trunk-branch');
  expect(text()).toContain('/Project/Memory/trunk-branch.md');
  expect(text()).toContain('Pinned, listed first');
  expect(text()).toContain('https://example.com/spec');
  await click('Edit');
  await click('Save');
  expect(calls.saves).toHaveLength(1);
  const [save] = calls.saves;
  expect(save.store).toBe('workspace');
  expect(save.name).toBe('trunk-branch');
  expect(save.input.etag).toBe('etag-trunk-branch');
  expect(save.input.description).toBe('About trunk-branch');
  expect(save.input.type).toBe('decision');
  expect(save.input.pin).toBe(true);
  expect(save.input.body).toBe('Body of trunk-branch.');
  expect(save.input.sources).toEqual([{ url: 'https://example.com/spec' }]);
});

test('a background refetch never gives an older draft a newer etag', async () => {
  const client = await render('page=trunk-branch');
  await click('Edit');
  const query = client.getQueryCache().getAll().find((item) => item.queryKey.includes('page'));
  if (!query) throw new Error('Memory page query not found');
  await act(async () => {
    client.setQueryData<MemoryStorePage>(query.queryKey, (page) => page && ({ ...page, body: 'Concurrent member update', etag: 'etag-concurrent' }));
  });
  await settle();
  await click('Save');
  expect(calls.saves[0]?.input).toMatchObject({ body: 'Body of trunk-branch.', etag: 'etag-trunk-branch' });
});

test('a save that lost the race says so and offers Reload', async () => {
  saveError = new sdk.ApiError('conflict', { status: 409, code: 'version_conflict' });
  await render('page=trunk-branch');
  await click('Edit');
  await click('Save');
  expect(text()).toContain('Someone changed this page. Reload to see it.');
  expect(button('Reload')).toBeDefined();
});

test('an agent page saves into that agent store; Delete sends the etag', async () => {
  await render('store=agent&agent=engineering&page=deploy-gotcha');
  await click('Edit');
  await click('Save');
  expect(calls.saves[0]).toMatchObject({ store: 'agent', name: 'deploy-gotcha', agent: 'engineering' });
  await click('Delete');
  await click('confirm delete');
  expect(calls.deletes).toEqual([['agent', 'deploy-gotcha', 'engineering', 'etag-deploy-gotcha']]);
});
