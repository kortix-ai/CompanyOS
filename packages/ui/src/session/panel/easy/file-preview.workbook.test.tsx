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
const handed: Array<{ filePath: string; editWorkbook?: boolean }> = [];
const realRenderer = await import('../../../files/viewer/file-content-renderer');
mock.module('../../../files/viewer/file-content-renderer', () => ({
  ...realRenderer,
  FileContentRenderer: (props: { filePath: string; editWorkbook?: boolean }) => {
    handed.push(props);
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

async function open(flag: boolean | undefined) {
  flags.artifact_feature_flag = flag;
  handed.length = 0;
  let view: ReturnType<typeof create> | null = null;
  await act(async () => {
    view = create(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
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
});
