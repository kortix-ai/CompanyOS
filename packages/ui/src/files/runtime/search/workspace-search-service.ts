import { ApiError, findWorkspaceVolumeFiles, findWorkspaceVolumeText } from '@kortix/sdk';
import { createWorkspaceSearchClient, parseWorkspacePaths, type WorkspaceSearchOptions } from '@kortix/sdk/workspace-search';
import { getRuntimeCacheKey } from '@kortix/sdk/react';
import { findFiles, findText, listFiles } from '../../../internal/files/runtime-files';
import { sessionFilesScope } from '../../../internal/files/session-drive-files';
import type { SessionWorkspaceVolume } from '../../../internal/files/session-workspace-volume';

const legacy = createWorkspaceSearchClient({ listFiles, findFiles }, getRuntimeCacheKey);

type SearchOptions = WorkspaceSearchOptions & { apiLimit?: number };

async function searchVolumeOrLegacy<T>(
  owner: SessionWorkspaceVolume | null,
  fromVolume: (owner: SessionWorkspaceVolume) => Promise<T>,
  fromBox: () => Promise<T>,
): Promise<T> {
  if (owner) {
    try {
      return await fromVolume(owner);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404 && error.code === 'no_workspace_volume')) throw error;
    }
  }
  return fromBox();
}

export function searchWorkspaceFileEntries(query: string, options?: SearchOptions, owner: SessionWorkspaceVolume | null = sessionFilesScope()) {
  return searchVolumeOrLegacy(owner, async ({ projectId, sessionId }) => {
    const paths = await findWorkspaceVolumeFiles(projectId, sessionId, query, { type: options?.type, limit: options?.limit ?? 50 });
    return parseWorkspacePaths(paths, options?.type === 'directory' ? paths : undefined);
  }, () => legacy.searchWorkspaceFileEntries(query, options));
}

export async function searchWorkspaceFilePaths(query: string, options?: SearchOptions, owner?: SessionWorkspaceVolume | null) {
  const entries = await searchWorkspaceFileEntries(query, options, owner);
  return entries.map(({ path, isDir }) => isDir ? `${path}/` : path);
}

export function searchWorkspaceFiles(query: string, limit = 50, owner?: SessionWorkspaceVolume | null) {
  return searchWorkspaceFilePaths(query, { limit, apiLimit: Math.max(limit, 100) }, owner);
}

export function searchWorkspaceText(pattern: string, owner: SessionWorkspaceVolume | null = sessionFilesScope()) {
  return searchVolumeOrLegacy(owner,
    ({ projectId, sessionId }) => findWorkspaceVolumeText(projectId, sessionId, pattern),
    () => findText(pattern),
  );
}
