import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { create } from 'react-test-renderer';

/**
 * The session panel's file preview asks the viewer to edit an .xlsx only while the project has the artifact
 * editors on (`artifact_feature_flag`, KRTX-5748). The viewer is stubbed to see what it is handed.
 */
const flags: Record<string, boolean | undefined> = {};
const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useFeatureFlag: (projectId: string | null | undefined, key: string) => ({
    enabled: projectId ? flags[key] : undefined,
    isLoading: false,
  }),
}));
// The daemon's upload never overwrites; Save must reach the SDK's overwrite with the exact path and bytes.
const writes: Array<{ path: string; bytes: number[] }> = [];
const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  writeFile: async (path: string, content: Blob) => {
    writes.push({ path, bytes: [...new Uint8Array(await content.arrayBuffer())] });
    return { path, bytes: content.size };
  },
}));
const { useFileSource } = await import('../../../files/viewer/file-source');
const handed: Array<{ filePath: string; editWorkbook?: boolean; save?: (path: string, file: File) => Promise<unknown> }> = [];
const realRenderer = await import('../../../files/viewer/file-content-renderer');
mock.module('../../../files/viewer/file-content-renderer', () => ({
  ...realRenderer,
  FileContentRenderer: (props: { filePath: string; editWorkbook?: boolean }) => {
    handed.push({ ...props, save: useFileSource().save });
    return null;
  },
}));

const { FilePreview } = await import('./file-preview');

const win = new Window();
const globals: Record<string, unknown> = {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
afterAll(async () => {
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** What the save asked the query cache to read again, and when that read finished. */
const refetches: Array<readonly unknown[]> = [];
let pendingRefetches: Array<() => void> = [];
const finishRefetch = () => {
  for (const resolve of pendingRefetches) resolve();
  pendingRefetches = [];
};
function client() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  queryClient.invalidateQueries = (filters) => {
    refetches.push(filters?.queryKey ?? []);
    return new Promise<void>((resolve) => pendingRefetches.push(resolve));
  };
  return queryClient;
}

async function open(flag: boolean | undefined) {
  flags.artifact_feature_flag = flag;
  handed.length = 0;
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={client()}>
        <FilePreview
          path="/workspace/out/budget.xlsx"
          name="budget.xlsx"
          shareContext={{ projectId: 'p1', sessionId: 's1' }}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () => view?.unmount());
  return handed.at(-1);
}

describe('session panel file preview', () => {
  test('edits an .xlsx only with artifact_feature_flag on', async () => {
    expect((await open(true))?.editWorkbook).toBe(true);
    expect((await open(false))?.editWorkbook).toBe(false);
    expect((await open(undefined))?.editWorkbook).toBe(false);
  });

  test('Save writes over the file itself through the SDK, then resolves only after the file is read again', async () => {
    writes.length = 0;
    refetches.length = 0;
    const save = (await open(true))?.save;
    if (!save) throw new Error('No save on the source');
    let resolved = false;
    const saving = save('/workspace/out/budget.xlsx', new File([new Uint8Array([80, 75, 3, 4, 255])], 'budget.xlsx')).then(() => {
      resolved = true;
    });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(writes).toEqual([{ path: '/workspace/out/budget.xlsx', bytes: [80, 75, 3, 4, 255] }]);
    // This file's text and bytes, in the keys the live hooks read them under.
    const serverUrl = realSdkReact.useRuntimeStore.getState().getActiveServerUrl();
    expect(refetches).toEqual([
      realSdkReact.fileContentKeys.file(serverUrl, '/workspace/out/budget.xlsx'),
      realSdkReact.binaryBlobKeys.file(serverUrl, '/workspace/out/budget.xlsx'),
    ]);
    // Not saved until the read-back lands: the grid then releases onto the saved bytes, not a cached older file.
    expect(resolved).toBe(false);
    finishRefetch();
    await saving;
    expect(resolved).toBe(true);
    // Flag off: the plain live source, which saves nothing.
    expect((await open(false))?.save).toBeUndefined();
  });
});
