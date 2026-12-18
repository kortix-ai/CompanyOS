import { afterEach, expect, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { searchWorkspaceFileEntries, searchWorkspaceText } from './workspace-search-service';

const originalFetch = globalThis.fetch;
const owner = { projectId: 'project-demo', sessionId: 'session-demo' };
const requests: string[] = [];

function serve(response: (url: URL) => Response) {
  configureKortix({ backendUrl: 'https://api.example.test/v1', getToken: async () => 'synthetic', sandboxId: 'box-demo' });
  globalThis.fetch = Object.assign(async (input: string | Request | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url.pathname);
    return response(url);
  }, { preconnect: originalFetch.preconnect });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  requests.length = 0;
});

test('scoped names and text use only the workspace volume, including directory results', async () => {
  const match = { path: 'src/report.md', lines: 'needle', line_number: 1, absolute_offset: 0, submatches: [{ start: 0, end: 6 }] };
  serve((url) => Response.json(url.searchParams.has('pattern') ? [match] : ['src/report.md', 'src/reports/']));
  expect(await searchWorkspaceFileEntries('report', undefined, owner)).toEqual([
    { path: '/workspace/src/report.md', name: 'report.md', isDir: false },
    { path: '/workspace/src/reports', name: 'reports', isDir: true },
  ]);
  expect(await searchWorkspaceText('needle', owner)).toEqual([match]);
  expect(requests).toEqual(Array(2).fill('/v1/workspaces/project-demo/sessions/session-demo/workspace-volume/files/find'));
});

for (const [status, code] of [[404, 'volume_not_found'], [503, 'workspace_volume_sync_pending']] as const) {
  test(`${code} is not a request to search in a sandbox`, async () => {
    serve(() => Response.json({ code }, { status }));
    await expect(searchWorkspaceFileEntries('report', undefined, owner)).rejects.toMatchObject({ status, code });
    await expect(searchWorkspaceText('needle', owner)).rejects.toMatchObject({ status, code });
    expect(requests).toEqual(Array(2).fill('/v1/workspaces/project-demo/sessions/session-demo/workspace-volume/files/find'));
  });
}
