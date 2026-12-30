import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/** The session's Drive list names a mount as the Drive page does, links to that folder, and says when it could not load. */

const browser = new Window({ url: 'http://localhost/workspaces/p1' });
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator, HTMLElement: browser.HTMLElement,
  Element: browser.Element, Node: browser.Node, getComputedStyle: browser.getComputedStyle.bind(browser), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { configurable: true, value });

const mount = (mountPath: string, subdir: string, role?: 'me') => ({
  driveId: 'd1', name: subdir.slice(1), kind: 'project', mountPath, subdir, readOnly: false, openConflicts: 0, latestConflictAt: null, ...(role ? { role } : {}),
});
let answer: () => Response;
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : String(input));
  return pathname.endsWith('/drives') ? answer() : Response.json({ project_id: 'p1', experimental: { drives: true } });
}, { preconnect: () => {} }));
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
const { SessionDrivesList } = await import('./session-drives-chip');

let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); });
afterAll(() => fetchSpy.mockRestore());

async function render(): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  await act(async () => root?.render(<QueryClientProvider client={client}><SessionDrivesList projectId="p1" sessionId="s1" /></QueryClientProvider>));
  await settle();
  return host;
}
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });

test('mounts read in the Drive page\u2019s names and open their exact folder', async () => {
  answer = () => Response.json({ drives: [mount('/drives/project', '/Project'), mount('/drives/r-d', '/R&D #1'), mount('/drives/me', '/Users/ana', 'me')], personal: true, skipped: [{ driveId: 'd1', name: '/Project/studio', reason: 'unavailable' }] });
  const host = await render();
  const links = Array.from(host.querySelectorAll('li a'), (a) => [a.querySelector('.truncate')?.textContent, a.getAttribute('href')]);
  expect(links).toEqual([
    ['Project files', '/workspaces/p1/drive?path=Project'],
    ['R&D #1', '/workspaces/p1/drive?path=R%26D%20%231'],
    ['My files', '/workspaces/p1/drive?path=Users/ana'],
  ]);
  expect(host.textContent).toContain('/drives/project');
  expect(host.querySelector('[role=status]')?.textContent).toContain('Project files / studio');
});

test('a list that fails to load says so, never "no folders", and Try again recovers', async () => {
  answer = () => Response.json({ error: 'Not found' }, { status: 404 });
  const host = await render();
  expect(host.textContent).toContain("Couldn't load Drive");
  expect(host.textContent).not.toContain('No folders are mounted');
  answer = () => Response.json({ drives: [mount('/drives/project', '/Project')], personal: false });
  const retry = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Try again');
  await act(async () => retry?.click());
  await settle();
  expect(host.textContent).toContain('Project files');
});
