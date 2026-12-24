import { afterEach, expect, mock, test } from 'bun:test';
import type { Artifact, ArtifactFolder } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { qk } from '../../../../../packages/sdk/src/react/query-keys';

// Mount the production Artifacts page. Only routing, the viewer, shell context and permission
// probes are substituted; the lists come from the real SDK hooks over a seeded cache.
const projectId = 'project-artifacts';
const pathname = `/workspaces/${projectId}/artifacts`;
const win = new Window({ width: 1440, height: 900, url: `https://app.example.test${pathname}` });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
for (const name of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(name) && !(name in globalThis))
    Object.assign(globalThis, { [name]: Reflect.get(win, name) });
}
// Bun has its own event classes; happy-dom dispatches only its own.
for (const name of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  Object.assign(globalThis, { [name]: Reflect.get(win, name) });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

mock.module('next/navigation', () => ({
  useParams: () => ({ id: projectId }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(win.location.search),
  useRouter: () => ({
    push: (href: string) => win.history.pushState(null, '', href),
    replace: () => {},
    prefetch: () => {},
    back: () => {},
  }),
}));
const realUiProvider = { ...(await import('@kortix/ui/providers/ui-provider')) };
mock.module('@kortix/ui/providers/ui-provider', () => ({
  ...realUiProvider,
  useUiViewerId: () => 'me',
}));
mock.module('@kortix/ui/internal/layout/sidebar-toggle', () => ({ SidebarToggle: () => null }));
const projectCan = await import('@kortix/ui/internal/lib/use-project-can');
mock.module('@kortix/ui/internal/lib/use-project-can', () => ({
  ...projectCan,
  useProjectCan: () => ({ allowed: true }),
}));

// After the DOM: Base UI reads at import whether there is one.
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { ArtifactsView } = await import('./apps-view');

const artifact = (id: string, title: string, owner: string, folder_id: string | null): Artifact => ({
  artifact_id: id, folder_id, project_id: projectId, title, description: null, type: 'doc', kind: 'doc',
  path: `artifacts/${id}`, entry: 'index.md', visibility: 'project', shared_with_user_ids: [], pinned: false,
  created_by: { user_id: owner, name: 'Synthetic Person', email: null, avatar_url: null }, created_by_session_id: null,
  can_manage: false, view_url: `https://files.example.test/${id}`, web_url: `https://app.example.test/a/${id}`,
  public_url: null, public_content_url: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
});
const folder: ArtifactFolder = {
  folder_id: 'folder-1', project_id: projectId, parent_folder_id: null, name: 'Team reports',
  icon: null, icon_glyph: null, can_manage: true,
};
const mine = artifact('a1', 'My plan', 'me', null);
const theirs = artifact('a2', 'Their plan', 'colleague', null);
const theirsFiled = artifact('a3', 'Their filed report', 'colleague', folder.folder_id);

let root: Root | undefined;
let client: QueryClient | undefined;
function close() {
  act(() => root?.unmount());
  root = undefined;
  client?.clear();
  document.body.replaceChildren();
}
afterEach(close);

async function open(artifacts: Artifact[], query = '') {
  close();
  win.history.replaceState(null, '', `${pathname}${query}`);
  const experimental = { artifacts: true };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client = queryClient;
  queryClient.setQueryData(qk.project.detail(projectId), { project: { project_id: projectId, experimental } });
  queryClient.setQueryData(qk.project.summary(projectId), { project_id: projectId, experimental });
  queryClient.setQueryData(qk.project.apps(projectId), []);
  queryClient.setQueryData(
    qk.project.artifactList(projectId, JSON.stringify({ scope: 'all', limit: 200 })),
    artifacts,
  );
  queryClient.setQueryData([...qk.project.artifacts(projectId), 'folders'], [folder]);
  const host = document.createElement('div');
  document.body.append(host);
  const mounted = createRoot(host);
  root = mounted;
  const page = () => (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ArtifactsView projectId={projectId} />
      </TooltipProvider>
    </QueryClientProvider>
  );
  await act(async () => mounted.render(page()));
  // The folder tiles load as their own chunk.
  await act(async () => {
    await import('@/features/artifacts/artifact-folders');
  });
  // A menu's items portal to the body.
  const button = (label: string) =>
    [...document.body.querySelectorAll<HTMLElement>('button, [role="tab"], [role="menuitem"]')].find(
      (el) => el.textContent?.trim() === label,
    );
  return {
    text: () => host.textContent ?? '',
    selected: () => host.querySelector('[role="tab"][aria-selected="true"]')?.textContent,
    click: async (label: string) => {
      const target = button(label);
      if (!target) throw new Error(`no "${label}" button`);
      await act(async () => target.click());
      // The URL mock keeps no subscription: render again to read the new URL. A menu mounts a tick later.
      await act(async () => {
        mounted.render(page());
        await new Promise((settle) => setTimeout(settle, 20));
      });
    },
  };
}

test("Artifacts opens on Yours: other people's artifacts wait under All", async () => {
  const page = await open([mine, theirs]);
  expect(page.selected()).toBe('Yours');
  expect(page.text()).toContain('My plan');
  expect(page.text()).not.toContain('Their plan');
});

test('a folder link shows everything in the folder, and its path leads up to All', async () => {
  const page = await open([mine, theirs, theirsFiled], `?folder=${folder.folder_id}`);
  expect(page.selected()).toBe('All');
  expect(page.text()).toContain('Their filed report');
  expect(page.text()).not.toContain('My plan');
  // The path keeps the tab it shows.
  await page.click('Artifacts');
  expect(win.location.search).toBe('?scope=all');
  expect(page.selected()).toBe('All');
  expect(page.text()).toContain('Team reports');
});

test('the picked tab is in the URL, so Back from an artifact returns to it', async () => {
  const page = await open([mine, theirs]);
  await page.click('All');
  expect(page.text()).toContain('Their plan');
  expect(win.location.search).toBe('?scope=all');
  const again = await open([mine, theirs], win.location.search);
  expect(again.selected()).toBe('All');
});

test('New folder moves to All, the tab that shows folders', async () => {
  const page = await open([mine]);
  expect(page.text()).not.toContain('Team reports');
  await page.click('Create');
  await page.click('Folder');
  expect(page.selected()).toBe('All');
  expect(page.text()).toContain('Team reports');
});

test('Yours with nothing in it says so, and Show all lists the rest', async () => {
  const page = await open([theirs]);
  expect(page.text()).toContain('No artifacts yet');
  expect(page.text()).not.toContain('No artifacts match');
  await page.click('Show all');
  expect(page.selected()).toBe('All');
  expect(page.text()).toContain('Their plan');
});
