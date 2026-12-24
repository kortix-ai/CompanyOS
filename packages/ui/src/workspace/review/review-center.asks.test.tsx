import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { SessionAsk } from '@kortix/sdk';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.PointerEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});
win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 1200, 900);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { qk } = await import('@kortix/sdk/react');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { renderToStaticMarkup } = await import('react-dom/server');
const { GrantRequestsSection } = await import('../../access/grant-requests/grant-requests-section');
const { ReviewCenter } = await import('./review-center');
const { MOCK_ITEMS } = await import('./mock-data');
const ask: SessionAsk = {
  id: 'question:synthetic',
  kind: 'question',
  session_id: 'synthetic-session',
  surface_session_id: 'synthetic-session',
  session_title: 'Test session',
  request_id: 'synthetic-request',
  title: 'Which report should I prepare?',
  asked_at: '2026-11-12T00:00:00Z',
  expires_at: null,
};

test('Needs you and the Questions filter open the same session question', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const opened: string[] = [];
  const router = { push: (href: string) => void opened.push(href), replace() {}, prefetch() {}, back() {} };
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost router={router}>
            <ReviewCenter
              initialItems={[]}
              sessionAsks={[ask]}
              needsYouDeck={() => <div>1 waits on you</div>}
            />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    const inboxRow = host.querySelector<HTMLButtonElement>('[data-testid="review-ask-row"]');
    expect(inboxRow?.textContent).toContain(ask.title);
    await act(async () => inboxRow!.click());
    expect(opened).toEqual([`/?${new URLSearchParams({ id: ask.id })}`]);
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain('Questions');
    const rows = host.querySelectorAll('[data-testid="review-ask-row"]');
    expect(rows.length).toBe(1);
    expect(rows[0]?.textContent).toContain(ask.title);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('open asks do not hide pagination for review items', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let loaded = false;
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter
              initialItems={[]}
              sessionAsks={[ask]}
              loadMore={{
                onLoadMore: () => {
                  loaded = true;
                },
                isLoading: false,
                isError: false,
              }}
            />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    const loadMore = Array.from(host.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Load more'),
    );
    expect(!!loadMore).toBe(true);
    await act(async () => loadMore?.click());
    expect(loaded).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('the session filter counts questions without review items', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter initialItems={[]} sessionAsks={[ask]} />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    await act(async () =>
      (host.querySelector('button[aria-label="Filter"]') as HTMLButtonElement)?.click(),
    );
    const session = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
      (item) => item.textContent?.trim() === 'Session',
    );
    expect(!!session).toBe(true);
    await act(async () => {
      session?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const options = Array.from(document.querySelectorAll('[role="menuitemradio"]'));
    expect(
      options.find((option) => option.textContent?.includes('All sessions'))?.textContent,
    ).toContain('1');
    expect(
      options.find((option) => option.textContent?.includes('Test session'))?.textContent,
    ).toContain('1');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("a person's access request, which no session carries, shows at the top of Needs you", async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <IntlTestProvider>
          <TestUiHost>
            <ReviewCenter initialItems={[]} sessionAsks={[]} needsYouRequests={<div data-testid="access-requests">1 access request</div>} />
          </TestUiHost>
        </IntlTestProvider>,
      ),
    );
    expect(host.querySelector('[data-testid="access-requests"]')?.textContent).toBe('1 access request');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('in the swipe view, a link to an ask that is gone opens the questions stack, not a review card', async () => {
  const approval = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlTestProvider>
            <TestUiHost searchParams={new URLSearchParams({ id: 'question:already-answered' }).toString()}>
              <ReviewCenter
                initialItems={[approval]}
                sessionAsks={[]}
                deckEnabled
                defaultView="cards"
                needsYouDeck={({ paused }) => <div data-testid="asks-deck">{paused ? 'paused' : 'shown'}</div>}
              />
            </TestUiHost>
          </IntlTestProvider>
        </QueryClientProvider>,
      ),
    );
    // The asks deck itself says the linked ask is no longer open (ask-deck.test.tsx).
    expect(host.querySelector('[data-testid="asks-deck"]')?.textContent).toBe('shown');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('in the swipe view, a new ask link opens the questions stack over an earlier pick of Reviews, and keeps it once answered', async () => {
  const approval = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (searchParams: string) =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlTestProvider>
          <TestUiHost searchParams={searchParams}>
            <ReviewCenter
              initialItems={[approval]}
              sessionAsks={[ask]}
              deckEnabled
              defaultView="cards"
              needsYouDeck={({ paused }) => <div data-testid="asks-deck">{paused ? 'paused' : 'shown'}</div>}
            />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  const pick = (label: string) => {
    const tab = [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent?.includes(label));
    if (!tab) throw new Error(`Missing tab ${label}`);
    // Tabs activate on mousedown.
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  };
  const deck = () => host.querySelector('[data-testid="asks-deck"]')?.textContent;
  try {
    await act(async () => render(''));
    await act(async () => pick('Questions'));
    expect(deck()).toBe('shown');
    await act(async () => pick('Reviews'));
    expect(deck()).toBe('paused');
    await act(async () => render(new URLSearchParams({ id: ask.id }).toString()));
    expect(deck()).toBe('shown');
    // The linked question answered: its link clears, the questions stay on show.
    await act(async () => render(''));
    expect(deck()).toBe('shown');
    // The viewer can still switch away.
    await act(async () => pick('Reviews'));
    expect(deck()).toBe('paused');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('an ask link opened from Waiting or Done opens the Questions view, where its deck is', async () => {
  const approval = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  // The connected page owns the segment (a server filter), as here.
  function Page({ searchParams }: { searchParams: string }) {
    const [segment, setSegment] = React.useState<'needs_you' | 'waiting' | 'done'>('needs_you');
    return (
      <TestUiHost searchParams={searchParams}>
        <ReviewCenter
          initialItems={[approval]}
          sessionAsks={[ask]}
          segment={segment}
          onSegmentChange={setSegment}
          needsYouDeck={() => <div data-testid="asks-deck">shown</div>}
        />
      </TestUiHost>
    );
  }
  const render = (searchParams: string) =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlTestProvider>
          <Page searchParams={searchParams} />
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  const pick = (label: string) => {
    const tab = [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent?.startsWith(label));
    if (!tab) throw new Error(`Missing tab ${label}`);
    // Tabs activate on mousedown.
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  };
  const deck = () => host.querySelector('[data-testid="asks-deck"]')?.textContent;
  const view = () => host.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
  try {
    await act(async () => render(''));
    // Needs you holds the review items; the questions have their own view.
    expect(deck()).toBeUndefined();
    for (const [away, id] of [['Done', ask.id], ['Waiting', 'question:synthetic-answered']]) {
      await act(async () => pick(away));
      expect(deck()).toBeUndefined();
      // A new ask link, in the same page.
      await act(async () => render(new URLSearchParams({ id }).toString()));
      expect(view()).toStartWith('Questions');
      expect(deck()).toBe('shown');
    }
    // The viewer can still leave the questions while the link stays.
    await act(async () => pick('Done'));
    expect(view()).toStartWith('Done');
    expect(deck()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test('on the Review page, an ask link opens the questions deck, not the first review item', async () => {
  const approval = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const replaced: string[] = [];
  const router = { push() {}, replace: (href: string) => void replaced.push(href), prefetch() {}, back() {} };
  const page = (searchParams: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider>
        <TestUiHost router={router} searchParams={searchParams}>
          <ReviewCenter
            layout="focus"
            initialItems={[approval]}
            sessionAsks={[ask]}
            needsYouDeck={() => <div data-testid="asks-deck">shown</div>}
          />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>
  );
  const link = new URLSearchParams({ id: ask.id }).toString();
  const host = document.createElement('div');
  document.body.append(host);
  const deck = () => host.querySelector('[data-testid="asks-deck"]')?.textContent;
  for (const opened of [true, false]) {
    const root = createRoot(host);
    replaced.length = 0;
    try {
      if (opened) {
        // Opened from a shared link: the deck shows, and no review item takes
        // the link's place in the URL.
        await act(async () => root.render(page(link)));
        expect(deck()).toBe('shown');
        expect(replaced).toEqual([]);
      } else {
        // No link: the page opens its first review item; a new ask link in
        // the same page then opens the deck.
        await act(async () => root.render(page('')));
        expect(deck()).toBeUndefined();
        expect(replaced).toEqual([`/?${new URLSearchParams({ id: approval.id })}`]);
        await act(async () => root.render(page(link)));
        expect(deck()).toBe('shown');
      }
    } finally {
      act(() => root.unmount());
    }
  }
  host.remove();
});

test('on the Review page, after an ask link the review cards still answer their keys', async () => {
  window.localStorage.removeItem('kortix.review.view');
  const approval = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const pushed: string[] = [];
  const router = { push: (href: string) => void pushed.push(href), replace() {}, prefetch() {}, back() {} };
  const page = (searchParams: string) => (
    <QueryClientProvider client={new QueryClient()}>
      <IntlTestProvider>
        <TestUiHost router={router} searchParams={searchParams}>
          <ReviewCenter
            layout="focus"
            deckEnabled
            defaultView="cards"
            initialItems={[approval]}
            sessionAsks={[ask]}
            needsYouDeck={() => <div data-testid="asks-deck">shown</div>}
          />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(page(new URLSearchParams({ id: ask.id }).toString())));
    expect(host.querySelector('[data-testid="asks-deck"]')?.textContent).toBe('shown');
    // Back to Needs you through the breadcrumb's view menu: the link clears.
    const trigger = [...document.querySelectorAll('button')].find((node) => node.textContent?.startsWith('Questions'));
    if (!trigger) throw new Error('Missing view menu');
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      trigger.click();
    });
    const needsYou = document.querySelector<HTMLElement>('[data-view="needs_you"]');
    if (!needsYou) throw new Error('Missing Needs you in the view menu');
    await act(async () => needsYou.click());
    await act(async () => root.render(page('')));
    expect(host.querySelector('[data-testid="asks-deck"]')).toBeNull();
    // Enter opens the top review card: the deck is not left paused.
    const deck = host.querySelector('[role="region"][tabindex="-1"]');
    if (!deck) throw new Error('Missing review cards');
    await act(async () => deck.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(pushed).toEqual([`/?${new URLSearchParams({ id: approval.id })}`]);
  } finally {
    act(() => root.unmount());
    host.remove();
    window.localStorage.removeItem('kortix.review.view');
  }
});

test('a connector approval opened in Review copies its own Review link', async () => {
  // A connector call (`call:<execution id>`) opens the approval pane.
  const mock = MOCK_ITEMS.find((item) => item.kind === 'approval' && item.status === 'needs_you')!;
  const approval = { ...mock, id: 'call:synthetic-execution' };
  const copied: string[] = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: async (text: string) => void copied.push(text) },
    configurable: true,
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlTestProvider>
            <TestUiHost pathname="/workspaces/w/review" searchParams={new URLSearchParams({ id: approval.id }).toString()}>
              <ReviewCenter layout="focus" initialItems={[approval]} sessionAsks={[]} />
            </TestUiHost>
          </IntlTestProvider>
        </QueryClientProvider>,
      ),
    );
    const copy = document.querySelector<HTMLButtonElement>('button[aria-label="Copy approval link"]');
    if (!copy) throw new Error('Missing copy link');
    await act(async () => copy.click());
    expect(copied).toEqual([`${window.location.origin}/workspaces/w/review?${new URLSearchParams({ id: approval.id })}`]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

function renderRequests(viewerId: string, request: Record<string, unknown> = {}) {
  const client = new QueryClient();
  client.setQueryData(qk.project.grantRequests('workspace'), {
    requests: [{
      request_id: 'request',
      requester_type: 'user',
      requester_user_id: 'alice',
      resource_type: 'app',
      resource_id: 'sales',
      status: 'open',
      asked_at: new Date().toISOString(),
      session_id: null,
      ...request,
    }],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost viewerId={viewerId}>
          <GrantRequestsSection workspaceId="workspace" sessionlessOnly />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  );
}

test('Review shows the requester a waiting status and a different reviewer the decision controls', () => {
  const own = renderRequests('alice');
  expect(own).toContain('You · App sales');
  expect(own).toContain('Waiting for a decision');
  expect(own).not.toContain('<button');
  const other = renderRequests('bob');
  expect(other).toContain('Approve');
  expect(other).toContain('Deny');
});

test('a session request names who asks and the session, not their ids', () => {
  const session = { resource_type: 'session', resource_id: '0b7c', requester_name: 'Avery Example', resource_name: 'Quarterly plan' };
  const shown = renderRequests('bob', session);
  expect(shown).toContain('Avery Example asks for Session Quarterly plan');
  // An older server sends no names.
  expect(renderRequests('bob', { ...session, requester_name: undefined, resource_name: undefined })).toContain('A member asks for Session 0b7c');
});
