'use client';

import { getProject } from '@kortix/sdk';
import { contract, qk, useFeatureFlag } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, useEffect } from 'react';

import { ProjectFilesProvider } from '../files/project/context';
import {
  registerChangeRequestHost,
  setOpenChangeRequest,
  useChangeRequestStore,
} from '../internal/stores/change-request-store';
import { registerReviewItemHost, setOpenReviewItem, useReviewItemStore } from '../internal/stores/review-item-store';
import { useOptionalSidebar } from '../primitives/sidebar';
import { useUiPathname } from '../providers/ui-provider';
import { changeRequestToOpenHere } from './change-request-here';

const ChangeRequestDetailDialog = lazy(() =>
  import('../files/project/components/change-request-detail-dialog').then((m) => ({ default: m.ChangeRequestDetailDialog })),
);
const ReviewItemOverPage = lazy(() => import('./review/review-item-over-page').then((m) => ({ default: m.ReviewItemOverPage })));

/** One change request over the page on screen, where it is read, merged or dismissed; `crId` null: closed. */
export function ChangeRequestOverPage({ projectId, crId, onChange }: { projectId: string; crId: string | null; onChange: (crId: string | null) => void }) {
  const project = useQuery({ queryKey: qk.project.summary(projectId), queryFn: () => getProject(projectId), ...contract('config') });
  return (
    <ProjectFilesProvider value={{ projectId, ref: project.data?.default_branch ?? 'main', defaultBranch: project.data?.default_branch }}>
      <Suspense fallback={null}>
        <ChangeRequestDetailDialog crId={crId} onClose={() => onChange(null)} onOpenChangeRequest={onChange} />
      </Suspense>
    </ProjectFilesProvider>
  );
}

/**
 * Every link to a change request of this workspace opens the request over the page on screen, wherever the link
 * stands: the sidebar, a list, a chat, a notification (`openChangeRequestHere`). Mounted once by the
 * workspace's shell; `kortix_v2_ux` off, links go to their page as before.
 */
export function WorkspaceChangeRequest({ projectId }: { projectId: string }) {
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  return v2 ? (
    <>
      <ChangeRequestHost key={projectId} projectId={projectId} />
      <ReviewItemHost key={`review:${projectId}`} projectId={projectId} />
    </>
  ) : null;
}

/** The output an ask in a chat opens (`openReviewItemHere`): it stays open when the answer takes the ask away. */
function ReviewItemHost({ projectId }: { projectId: string }) {
  const itemId = useReviewItemStore((state) => state.itemId);
  const pathname = useUiPathname();
  useEffect(() => registerReviewItemHost(projectId), [projectId]);
  useEffect(() => setOpenReviewItem(null), [pathname]);
  return itemId ? (
    <Suspense fallback={null}>
      <ReviewItemOverPage projectId={projectId} itemId={itemId} onChange={setOpenReviewItem} />
    </Suspense>
  ) : null;
}

function ChangeRequestHost({ projectId }: { projectId: string }) {
  const crId = useChangeRequestStore((state) => state.crId);
  const pathname = useUiPathname();
  const setOpenMobile = useOptionalSidebar()?.setOpenMobile;
  useEffect(() => registerChangeRequestHost(projectId), [projectId]);
  // It stands over one page: "Open session" or Back leaves it behind.
  useEffect(() => setOpenChangeRequest(null), [pathname]);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!link || link.closest('[data-no-panel], [data-kx-desktop-tabs]')) return;
      const target = changeRequestToOpenHere(link.getAttribute('href')!, projectId, window.location.pathname);
      if (!target) return;
      event.preventDefault();
      // On a phone the sidebar is a sheet over the page.
      setOpenMobile?.(false);
      setOpenChangeRequest(target);
    };
    // Capture: before the link's own handler, which navigates.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [projectId, setOpenMobile]);
  return crId ? <ChangeRequestOverPage projectId={projectId} crId={crId} onChange={setOpenChangeRequest} /> : null;
}
