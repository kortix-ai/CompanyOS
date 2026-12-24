/** Escape and a click outside keep a typed, unsent note; the dialog closes once nothing would be lost. */
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['document', 'navigator', 'location', 'history', 'localStorage', 'customElements']) globals[key] = Reflect.get(win, key);
globals.window = win;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) globals[key] = Reflect.get(win, key);

const { configureKortix } = await import('@kortix/sdk');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { ReviewItemOverPage } = await import('./review-item-over-page');

const item = {
  review_item_id: 'work-1', project_id: 'p1', kind: 'output', status: 'needs_you', risk: 'none',
  title: 'Monthly report', agent_name: 'pilot', source: 'web', detail: {}, origin_session_id: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  metadata: { work: {
    revision: 1, can_act: true, files: [{ path: 'report.bin', ref: 'a'.repeat(40) }],
    events: [{ id: 'e1', kind: 'submitted', revision: 1, at: '2026-12-01T00:00:00Z' }],
  } },
};
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) =>
    String(input instanceof Request ? input.url : input).includes('/review/items/')
      ? Response.json({ review_item: item })
      : Response.json({}),
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

test('a typed note survives a click outside and the first Escape', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let closed = 0;
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost>
          <ReviewItemOverPage projectId="p1" itemId="work-1" onChange={() => { closed += 1; }} />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await settle();
  const escape = () => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  const outside = () => act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Kind = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      host.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, button: 0 }));
    }
  });
  try {
    const ask = document.querySelector<HTMLElement>('button[aria-label="Request changes"]') ?? document.querySelector<HTMLElement>('[data-testid="action-pill"] button[title]')!;
    await act(async () => ask.click());
    const note = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Use the new logo');
      note.dispatchEvent(new Event('input', { bubbles: true }));
      note.focus();
    });
    expect(note.value).toBe('Use the new logo');
    await outside();
    expect(closed).toBe(0);
    await escape();
    expect(closed).toBe(0);
    expect(document.activeElement === note).toBe(false);
    await escape();
    expect(closed).toBe(1);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});
