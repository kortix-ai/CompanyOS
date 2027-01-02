'use client';

import { useSessionDrives } from '@kortix/sdk/react';
import { useEffect } from 'react';

import { sessionPathOfDriveFile } from '../../internal/files/session-drive-files';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { driveLinkOf } from './drive-link';
import { useProjectDrive } from './use-drives';

/**
 * On a session's own page, a link in its chat to a Drive file opens that file in the session's panel, when the
 * session mounts a folder that holds it. Any other Drive link, and a modified click, opens the Drive page. An
 * Agent's page opens every Drive link itself (`agentLinkTarget`). `sessionId` null: off.
 */
export function useSessionDriveLinks(projectId: string | undefined, sessionId: string | null) {
  const mounts = useSessionDrives(projectId, sessionId ?? undefined).data?.drives;
  const personal = useProjectDrive(projectId, !!sessionId && !!mounts?.length).data?.personalFolder ?? null;
  useEffect(() => {
    if (!projectId || !sessionId || !mounts?.length) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!link || link.closest('[data-agent-links], [data-no-panel]')) return;
      if (link.closest('[data-posted-session]')?.getAttribute('data-posted-session') !== sessionId) return;
      const target = driveLinkOf(link.getAttribute('href')!, projectId, personal);
      const path = target?.kind === 'file' ? sessionPathOfDriveFile(target.path, mounts) : null;
      if (!path) return;
      event.preventDefault();
      useFilePreviewStore.getState().openPreview(path);
    };
    // Capture: before the link's own handler, which navigates.
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [projectId, sessionId, mounts, personal]);
}
