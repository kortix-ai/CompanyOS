'use client';

import { useSessionIds } from '../../../providers/session-ids';
import { useFilesScope } from './use-files-scope';
import { useQuery } from '@tanstack/react-query';
import { searchWorkspaceFilePaths } from '../search/workspace-search-service';

export const fileSearchKeys = {
  files: (serverUrl: string, query: string, type?: 'file' | 'directory', limit?: number) =>
    ['runtime-files', 'search', 'files', serverUrl, query, type ?? 'all', limit ?? 50] as const,
};

/**
 * Search for files and directories by name (fuzzy match).
 * Searches the session’s volume, or the legacy finder on box-disk sessions.
 *
 * Enable only when the user has typed a query (debounce upstream).
 */
export function useFileSearch(
  query: string,
  options?: { type?: 'file' | 'directory'; limit?: number; enabled?: boolean },
) {
  const scope = useFilesScope();
  const { projectId, sessionId } = useSessionIds();
  const limit = options?.limit ?? 50;

  return useQuery<string[]>({
    queryKey: fileSearchKeys.files(scope, query, options?.type, limit),
    queryFn: () => searchWorkspaceFilePaths(query, { type: options?.type, limit }, projectId && sessionId ? { projectId, sessionId } : undefined),
    enabled: query.length > 0 && options?.enabled !== false,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}
