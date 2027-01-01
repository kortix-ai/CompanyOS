import { expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { decodeSpaceSegment } from '../../../../../../../../../../packages/ui/src/lib/routes';

const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
const params = { id: 'workspace-a', slug: 'design%20team' };
const chat = { enabled: false, isLoading: true };
const send = mock(async () => {});
mock.module('next/navigation', () => ({
  useParams: () => params,
  notFound: () => { throw new Error('not found'); },
}));
mock.module('@kortix/ui', () => ({ decodeSpaceSegment }));
mock.module('@kortix/sdk/react', () => ({ useFeatureFlag: () => chat }));
mock.module('@/hooks/projects/use-project-send-gate', () => ({ useProjectSendGate: () => send }));
const loaded: string[] = [];
for (const kind of ['file', 'folder']) {
  mock.module(`@/features/drives/space-${kind}-view`, () => {
    loaded.push(kind);
    const view = ({ projectId, path }: { projectId: string; path: string }) => `${projectId}:${path}`;
    return kind === 'file' ? { SpaceFileView: view } : { SpaceFolderView: view };
  });
}
let tab = 'timeline';
type Channel = {
  target: { kind: string; slug: string };
  beforeSend: () => Promise<void>;
  renderFile: (value: { path: string }) => ReactNode;
  renderFolder: (value: { path: string }) => ReactNode;
};
mock.module('@kortix/ui/workspace', () => ({
  SpaceView: ({ target, beforeSend, renderFile, renderFolder }: Channel) => {
    if (tab === 'folder') return renderFolder({ path: '/docs' });
    if (tab === 'file') return renderFile({ path: '/docs/report.md' });
    return <button onClick={beforeSend}>{target.kind}:{target.slug}</button>;
  },
}));
const { default: Page } = await import('./page');

test('channel access, slug decoding and send need no Drive code until a tab opens', async () => {
  expect(Page()).toBeNull();
  chat.isLoading = false;
  expect(Page).toThrow('not found');
  chat.enabled = true;
  params.slug = '%zz';
  expect(Page).toThrow('not found');
  params.slug = 'design%20team';
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () => act(async () => { root.render(<Page />); });
  await render();
  expect(host.textContent).toBe('channel:design team');
  host.querySelector('button')?.click();
  expect(send).toHaveBeenCalledTimes(1);
  expect(loaded).toEqual([]);
  tab = 'folder';
  await render();
  expect(host.textContent).toBe('workspace-a:/docs');
  expect(loaded).toEqual(['folder']);
  tab = 'file';
  await render();
  expect(host.textContent).toBe('workspace-a:/docs/report.md');
  expect(loaded).toEqual(['folder', 'file']);
  await act(async () => root.unmount());
});
