'use client';

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useImpersonation } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { useTranslations } from '../../i18n';
import { workspaceVolumePath } from '../../internal/files/session-workspace-volume';
import { sessionDriveMountPath } from '../../internal/files/session-drive-files';
import { useSessionIds } from '../../providers/session-ids';
import { useUiHostConfig } from '../../providers/ui-provider';
import type { FileSource } from './file-source';

export function useWorkspaceHtmlRequest(path: string | null | undefined, target: FileSource['workspacePreview']) {
  const ids = useSessionIds();
  const { projectId, sessionId } = target === true ? ids : target ?? {};
  const { sessionWorkspacePreviewPath } = useUiHostConfig();
  const impersonation = useImpersonation();
  const absolute = path && !sessionDriveMountPath(path) && workspaceVolumePath(path);
  return projectId && sessionId && sessionWorkspacePreviewPath && !impersonation && absolute && /\.html?$/i.test(absolute)
    ? `${sessionWorkspacePreviewPath}/${encodeURIComponent(projectId)}/${encodeURIComponent(sessionId)}?${new URLSearchParams({ path: absolute })}`
    : null;
}

async function openAddress(request: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(request, { method: 'POST', signal });
  if (!response.ok) throw new Error(`Preview unavailable (${response.status})`);
  const body: { path?: string } = await response.json();
  if (!body.path?.startsWith('/v1/workspace-preview/')) throw new Error('Invalid preview address');
  return body.path;
}

export function WorkspaceHtmlFrame({ request, fileName, reloadKey, frame }: {
  request: string;
  fileName: string;
  reloadKey?: string | number;
  frame: (url: string, title: string) => React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const preview = useQuery({
    queryKey: ['workspace-html-preview', request, reloadKey],
    queryFn: ({ signal }) => openAddress(request, signal),
    retry: false,
    staleTime: 10 * 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
  });
  if (preview.isError) {
    return <div className="text-muted-foreground flex h-full flex-col items-center justify-center gap-2 text-xs">
      <p>{t.raw('texte65afdeb4024')}</p>
      <Button variant="outline" onClick={() => void preview.refetch()}>{t.raw('text942087cc2d41')}</Button>
    </div>;
  }
  return preview.data ? frame(preview.data, fileName) : <div className="grid h-full place-items-center"><Loading /></div>;
}

export function WorkspaceHtmlOpenTab({ request }: { request: string | null }) {
  const t = useTranslations('artifacts');
  if (!request) return null;
  return <Button
    variant="ghost"
    size="icon"
    aria-label={t('openNewTab')}
    title={t('openNewTab')}
    onClick={() => {
      // Electron keeps a real popup on the signed-in storage partition. The
      // page loses access to its opener before any user-written bytes load.
      const tab = window.open('', '_blank', 'popup');
      if (!tab) return;
      tab.opener = null;
      void openAddress(request).then((path) => tab.location.replace(path), () => tab.close());
    }}
  ><ArrowSquareOutIcon /></Button>;
}
