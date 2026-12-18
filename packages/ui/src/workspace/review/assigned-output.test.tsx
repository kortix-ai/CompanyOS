import { afterEach, expect, mock, test } from 'bun:test';
import type { ReviewInboxAction, ReviewInboxItem } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1280, height: 800 });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'navigator', 'location', 'history', 'localStorage', 'customElements', 'Event', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}

const sdk = await import('@kortix/sdk');
const { qk } = await import('@kortix/sdk/react');
const { QueryClient, QueryClientProvider, notifyManager } = await import('@tanstack/react-query');
notifyManager.setScheduler(queueMicrotask);
const calls: ReviewInboxAction[] = [];
const image = { type: 'image', path: 'poster.png', ref: 'commit' };
const now = new Date().toISOString();
const sample: ReviewInboxItem = {
  id: 'review', project_id: 'project', source_key: 'edit', kind: 'output', ask: 'Approve this edit?',
  main_visual: image, current_revision: 2, phase: 'human_review', status: 'needs_you', risk: 'low',
  origin_agent: 'maker', origin_session_id: 'session', reviewer_id: 'person', reviewer_agent: 'reviewer',
  created_at: now, updated_at: now, expires_at: null, outcome: null,
  parts: [
    image, { type: 'video', path: 'demo.mp4', ref: 'commit' },
    { type: 'diff', patch: '+ A new line' }, { type: 'kortix_doc', title: 'Launch checklist', path: 'index.md', text: 'A new line' },
  ],
  events: [{ revision: 1, event_type: 'changes', body: 'Add a new line', actor_agent: 'reviewer', created_at: now }],
};
let item: ReviewInboxItem;
mock.module('@kortix/sdk', () => ({
  ...sdk,
  getReviewInboxItem: async () => ({ item }),
  actReviewInboxItem: async (_project: string, _id: string, input: ReviewInboxAction) => {
    calls.push(input);
    item = { ...item, status: 'done', phase: 'done', outcome: 'approved', events: [
      ...item.events!, { revision: 2, event_type: 'approve', body: null, actor_agent: null, created_at: now, delivery: 'delivered' },
    ] };
    return { item };
  },
}));
const media = await import('../../files/project/hooks/use-binary-blob');
mock.module('../../files/project/hooks/use-binary-blob', () => ({
  ...media,
  useBinaryBlob: (file: string) => ({ blobUrl: 'blob:' + file, error: null }),
}));
const { AssignedOutput } = await import('./assigned-output');
const client = new QueryClient();
const key = [...qk.project.reviewItemsScope('project'), 'evidence', 'review', undefined];
let root: Root;

function mount(overrides: Partial<ReviewInboxItem> = {}) {
  item = { ...sample, ...overrides };
  client.setQueryData(key, { item });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <QueryClientProvider client={client}>
      <AssignedOutput projectId="project" id="review" onCommitted={() => {}} />
    </QueryClientProvider>,
  ));
}

afterEach(() => {
  act(() => root.unmount());
  client.clear();
  calls.length = 0;
  document.body.innerHTML = '';
});

const button = (name: string) =>
  Array.from(document.querySelectorAll('button')).find((node) => node.textContent?.startsWith(name));

test('an output names the approved version and shows delivery after all four files load', async () => {
  mount();
  expect(document.body.textContent).toContain('Add a new line');
  expect(button('Approve')?.disabled).toBe(true);
  act(() => { document.querySelector('img')!.dispatchEvent(new Event('load')); });
  act(() => button('demo.mp4')!.click());
  act(() => { document.querySelector('video')!.dispatchEvent(new Event('loadeddata')); });
  act(() => button('Changes')!.click());
  expect(document.querySelector('pre')?.textContent).toContain('+ A new line');
  expect(button('Approve')?.disabled).toBe(true);
  act(() => button('Launch checklist')!.click());
  expect(document.querySelector('pre')?.textContent).toContain('A new line');
  expect(button('Approve')?.disabled).toBe(false);
  await act(async () => { button('Approve')!.click(); });
  expect(calls).toEqual([{ key: expect.any(String), expected_revision: 2, verdict: 'approve' }]);
  expect(document.body.textContent).toContain('Delivered to the session');
  expect(button('Approve')).toBeUndefined();
});

test('a superseded revision cannot be approved', () => {
  mount({ revision: 1 });
  expect(button('Approve')).toBeUndefined();
  expect(button('Request changes')).toBeUndefined();
});

test('a pending reviewer agent keeps the output read-only', () => {
  mount({ phase: 'agent_review', status: 'waiting' });
  expect(button('Approve')).toBeUndefined();
  expect(button('Request changes')).toBeUndefined();
});

test('a new revision clears the previous file checks', async () => {
  mount({ parts: [image] });
  act(() => { document.querySelector('img')!.dispatchEvent(new Event('load')); });
  expect(button('Approve')?.disabled).toBe(false);
  await act(async () => {
    item = { ...item, current_revision: 3 };
    await client.invalidateQueries({ queryKey: key });
  });
  expect(button('Approve')?.textContent).toContain('Version 3');
  expect(button('Approve')?.disabled).toBe(true);
});

test('a failed film shows a retry action and keeps approval disabled', () => {
  mount();
  act(() => button('demo.mp4')!.click());
  act(() => { document.querySelector('video')!.dispatchEvent(new Event('error')); });
  expect(document.querySelector('[role=alert]')?.textContent).toContain('The video could not be played');
  expect(button('Try again')).toBeDefined();
  expect(button('Approve')?.disabled).toBe(true);
});

test('stale feedback skipped by the session is not a failed delivery', () => {
  mount({ events: [{ ...sample.events![0]!, revision: 2, delivery: 'skipped' }] });
  expect(document.querySelector('[role=status]')?.textContent).toContain('Skipped');
  expect(document.body.textContent).not.toContain('Delivery failed');
});
