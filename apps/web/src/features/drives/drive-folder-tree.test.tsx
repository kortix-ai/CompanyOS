import type { ComponentProps } from 'react';
import type { Drive, DriveEntry } from '@kortix/sdk';
import { createFilesStore, FilesStoreProvider } from '@kortix/ui/internal/stores/files-store';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

const win = new Window();
Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let entries: DriveEntry[] = [];
const folderEntries = new Map<string, DriveEntry[]>();
let status = { isLoading: false, isError: false, isSuccess: true, isFetching: false };
const { getFileIcon } =
  await import('../../../../../packages/ui/src/files/project/components/file-icon');
// Keep whatever the registry holds (the real barrel, or an earlier file's
// mock) and re-add this graph's stubs: bun freezes a mocked module's static
// export shape at the first `mock.module` in the process, so the first
// registrant must spread the real barrel for later graphs to link.
const files = await import('@kortix/ui/files');
mock.module('@kortix/ui/files', () => ({
  ...files,
  getFileIcon,
  useDriveFolder: (_: string, path: string) => ({ data: { entries: path === '/' ? entries : folderEntries.get(path) ?? [] }, ...status, refetch: () => {} }),
}));
const store = createFilesStore();
const { createRoot } = await import('react-dom/client');
const { DriveFolderTree } = await import('./drive-folder-tree');
const drive: Drive = {
  driveId: 'synthetic-drive',
  accountId: 'synthetic-account',
  projectId: 'synthetic-project',
  kind: 'project',
  name: 'Test drive',
  sizeBytes: 0,
  sizeLimitBytes: null,
  fileCount: 0,
  lastChangeAt: null,
  createdAt: '',
  updatedAt: '',
  access: 'manage',
  personalFolder: null,
  sharedDrives: true,
};
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  folderEntries.clear();
  status = { isLoading: false, isError: false, isSuccess: true, isFetching: false };
  store.getState().goBackToBrowser();
});
function entry(name: string, type: DriveEntry['type']): DriveEntry {
  return { name, path: `/${name}`, type, size: 0, mtime: 0, access: 'manage' };
}
async function render(items: DriveEntry[], state = status, client = new QueryClient(), currentDrive = drive, repo?: ComponentProps<typeof DriveFolderTree>['repo']) {
  status = state;
  entries = items;
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <FilesStoreProvider store={store}>
          <DriveFolderTree drive={currentDrive} path="/" onOpen={() => {}} repo={repo} />
        </FilesStoreProvider>
      </QueryClientProvider>,
    ),
  );
}
test('a folder containing only files retains its collapse control', async () => {
  folderEntries.set('/Folder', [{ ...entry('notes.txt', 'file'), path: '/Folder/notes.txt' }]);
  await render([entry('Folder', 'dir')]);
  const toggle = document.querySelector<HTMLButtonElement>('button[aria-label="Open Folder"]');
  await act(async () => toggle?.click());
  expect(document.querySelector('button[title="notes.txt"]')).not.toBeNull();
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  await act(async () => toggle?.click());
  expect(document.querySelector('button[title="notes.txt"]')).toBeNull();
});
test('mixed directories show folders before alphabetically ordered visible files', async () => {
  await render([
    entry('z.txt', 'file'),
    entry('a.txt', 'file'),
    entry('Folder', 'dir'),
    entry('.hidden', 'file'),
  ]);
  const names = Array.from(
    document.querySelectorAll('nav button[title]'),
    (button) => button.getAttribute('title'),
  );
  expect(names).toEqual(['Folder', 'a.txt', 'z.txt']);
});
test('empty directories do not claim they can expand', async () => {
  await render([]);
  expect(document.querySelector('button[aria-expanded]')).toBeNull();
});

test('selecting a file opens the shared preview with its sibling file list', async () => {
  await render([entry('a.txt', 'file'), entry('b.txt', 'file')]);
  const file = document.querySelector<HTMLButtonElement>('button[title="b.txt"]');
  await act(async () => file?.click());
  expect(store.getState().selectedFilePath).toBe('/b.txt');
  expect(store.getState().filePathList).toEqual(['/a.txt', '/b.txt']);
  expect(store.getState().currentFileIndex).toBe(1);
  expect(store.getState().view).toBe('viewer');
});

test('Users groups people and disambiguates names without merging identities', async () => {
  const person = entry('Sample Person', 'dir');
  folderEntries.set('/Users', [
    { ...person, path: '/Users/sample.a' },
    { ...person, path: '/Users/sample.b' },
  ]);
  await render([entry('Company', 'dir'), entry('Users', 'dir')]);
  const names = () => [...document.querySelectorAll('nav button[title]')].map((b) => b.getAttribute('title'));
  expect(names()).toEqual(['Company', 'Users']);
  const expand = document.querySelector<HTMLButtonElement>('button[aria-label="Open Users"]');
  await act(async () => expand?.click());
  expect(names()).toEqual(['Company', 'Users', 'Sample Person (sample.a)', 'Sample Person (sample.b)']);
});

for (const state of [
  { isLoading: true, isError: false, isSuccess: false, isFetching: true },
  { isLoading: false, isError: true, isSuccess: false, isFetching: false },
]) {
  test(`unknown root does not hide navigation: ${JSON.stringify(state)}`, async () => {
    await render([], state);
    expect(document.querySelector('nav')?.textContent).toContain('All files');
  });
}

test('members see one navigation without a separate share shelf or unrelated folders', async () => {
  const client = new QueryClient();
  const person = { ...entry('Sample Person', 'dir'), path: '/Users/sample', access: 'write' as const };
  client.setQueryData(qk.drives.files(drive.driveId, '/Users'), { entries: [person], access: 'none' });
  await render([entry('Users', 'dir'), entry('Marketing', 'dir')], status, client, {
    ...drive, personalFolder: person.path, access: 'none', sharedWithMe: [{ path: '/Marketing', access: 'read' }],
  });
  const nav = document.querySelector('nav');
  expect(nav?.textContent).toContain('My files');
  expect(nav?.textContent).toContain('Users');
  expect(nav?.textContent).not.toContain('Company');
  expect(nav?.textContent).not.toContain('Repo');
  expect(nav?.querySelectorAll('button[title="Marketing"]')).toHaveLength(1);
});


test('Repo is an optional source in the same navigation and opens independently', async () => {
  const onOpen = mock(() => {});
  await render([entry('Marketing', 'dir')], status, new QueryClient(), drive, { active: true, onOpen });
  const row = Array.from(document.querySelectorAll('nav button')).find((button) => button.textContent === 'Repo');
  expect(row?.getAttribute('aria-current')).toBe('location');
  if (!(row instanceof window.HTMLButtonElement)) throw new Error('Missing Repo button');
  await act(async () => row.click());
  expect(onOpen).toHaveBeenCalledTimes(1);
});

test('a private channel folder shows its name once, beside the channel glyph', async () => {
  await render([{ ...entry('#synthetic-channel', 'dir'), path: '/Channels/synthetic-id' }]);
  const names = [...document.querySelectorAll('nav button[title]')].map((b) => b.getAttribute('title'));
  expect(names).toEqual(['synthetic-channel']);
});
