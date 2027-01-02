import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { SpaceDetailPage } from '@kortix/ui/workspace/session-spaces/space-detail-page';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
mock.module('next/navigation', () => ({ useParams: () => ({ id: 'project-a', groupId: 'team%20b' }) }));
const loaded: string[] = [];
mock.module('@/features/drives/space-folder-view', () => {
  loaded.push('folder');
  return { DriveFolderAt: ({ projectId, path, ownFolder }: { projectId: string; path: string; ownFolder: string }) => `${projectId}:${path}:${ownFolder}` };
});
mock.module('@/features/drives/space-file-view', () => {
  loaded.push('file');
  return { SpaceFileView: ({ projectId, path, title }: { projectId: string; path: string; title: string }) => `${projectId}:${path}:${title}` };
});
let tab = 'home';
mock.module('@kortix/ui/workspace/session-spaces/space-detail-page', () => ({
  SpaceDetailPage: ({ projectId, groupId, renderFolder, renderFile }: ComponentProps<typeof SpaceDetailPage>) => {
    const folder = renderFolder?.({ path: '/docs', place: 'Team', ownFolder: '/Spaces/b', missing: null });
    if (tab === 'folder') return folder;
    if (tab === 'file') return renderFile?.({ path: '/docs/a.md', title: 'Notes', missing: null });
    return `${projectId}:${groupId}`;
  },
}));
const { default: Page } = await import('./page');

test('creating an inactive folder element does not load Drive; mounting each tab loads only its view', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () => act(async () => { root.render(<Page />); });
  await render();
  expect(host.textContent).toBe('project-a:team b');
  expect(loaded).toEqual([]);
  tab = 'file';
  await render();
  expect(host.textContent).toBe('project-a:/docs/a.md:Notes');
  expect(loaded).toEqual(['file']);
  tab = 'folder';
  await render();
  expect(host.textContent).toBe('project-a:/docs:/Spaces/b');
  expect(loaded).toEqual(['file', 'folder']);
  await act(async () => root.unmount());
});
