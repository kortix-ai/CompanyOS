import { afterAll, expect, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { create } from 'react-test-renderer';

/**
 * One volume-state lookup serves the file panel (a mounted hook) and the file
 * client's reads. A panel that unmounts while the lookup is in flight (a
 * source swap remounts it) must not cancel the lookup a read waits on: the read
 * would lose its volume and fall back to the stopped computer (503).
 */
let releaseLookup = () => {};
const lookup = new Promise<void>((resolve) => {
  releaseLookup = resolve;
});
const requests: string[] = [];
const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  requests.push(url.pathname);
  const base = '/v1/workspaces/p1/sessions/s1/workspace-volume';
  if (url.pathname === base) {
    await lookup;
    request.signal.throwIfAborted();
    return Response.json({ name: 'kws-s1', region: null, mount: '/workspace', box: 'stopped', writable: true });
  }
  if (url.pathname === `${base}/files/content`) return new Response('from the volume', { headers: { etag: '"v1"' } });
  return new Response('{}', { status: 503 });
}, { preconnect: globalThis.fetch.preconnect }));
configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'test' });
afterAll(() => fetchSpy.mockRestore());

const { setSessionDriveFilesScope } = await import('./session-drive-files');
const { useWorkspaceVolumeSource } = await import('./session-workspace-volume');
const { readFile } = await import('./runtime-files');
const { SessionIdsProvider } = await import('../../providers/session-ids');

function Panel() {
  useWorkspaceVolumeSource(true);
  return null;
}

test('a read waiting on the volume lookup still reads the volume after the panel that started it unmounts', async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const undo = setSessionDriveFilesScope({ projectId: 'p1', sessionId: 's1', queryClient });
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={queryClient}>
        <SessionIdsProvider projectId="p1" sessionId="s1">
          <Panel />
        </SessionIdsProvider>
      </QueryClientProvider>,
    );
  });
  try {
    const read = readFile('/workspace/a.txt');
    await act(async () => view?.unmount());
    releaseLookup();
    expect(await read).toMatchObject({ type: 'text', content: 'from the volume', revision: '"v1"' });
    expect(requests.filter((path) => path.includes('/p/'))).toEqual([]);
  } finally {
    undo();
    queryClient.clear();
  }
});
