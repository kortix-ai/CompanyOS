'use client';

/**
 * useWorkspaceSearch — Standalone file/folder/content search hook.
 *
 * Reusable across CMD+K palette, @-mention input, file browser, etc.
 * Uses the workspace volume when the session has one.
 *
 * Features:
 *   - Debounced async search (configurable delay)
 *   - Parallel file + directory search for maximum coverage
 *   - Smart ranking: exact basename > startsWith > includes > path > fuzzy
 *   - Depth penalty (shallower results rank higher)
 *   - Content search via prefix (e.g. ">" prefix for ripgrep)
 *   - Returns structured results with name, path, isDir
 */

import { type WorkspaceSearchEntry } from '@kortix/sdk/workspace-search';
import type { FindMatch } from '../../../internal/files/types';
import { useSessionIds } from '../../../providers/session-ids';
import { useFilesScope } from './use-files-scope';
import { useEffect, useMemo, useState } from 'react';
import {
  searchWorkspaceFileEntries,
  searchWorkspaceFilePaths,
  searchWorkspaceText,
} from '../search/workspace-search-service';

// ── Types ────────────────────────────────────────────────────────────────

export type FileSearchResult = WorkspaceSearchEntry;

export interface WorkspaceSearchState {
  /** File/directory results (for name search) */
  results: FileSearchResult[];
  /** Content match results (for text/ripgrep search) */
  textResults: FindMatch[];
  /** Whether a search is in progress */
  isLoading: boolean;
  /** The query that produced the current results */
  searchedQuery: string;
  /** Whether the current query is a content search */
  isContentSearch: boolean;
  /** Effective query (without content search prefix) */
  effectiveQuery: string;
  /** Convenience: true if there are any results */
  hasResults: boolean;
}

export interface UseWorkspaceSearchOptions {
  /** Debounce delay in ms (default: 150) */
  debounceMs?: number;
  /** Max file results to return (default: 50) */
  maxResults?: number;
  /** Max content results to return (default: 50) */
  maxTextResults?: number;
  /** Prefix that triggers content search (default: ">") */
  contentSearchPrefix?: string;
  /** Per-API call limit (default: 100) */
  apiLimit?: number;
  /** Minimum query length to trigger search (default: 1) */
  minQueryLength?: number;
}

// ── Standalone async search (for @-mentions, callbacks, etc.) ─────────────

/**
 * One-shot async file+folder search with ranking.
 * Returns plain `string[]` paths (dirs have trailing `/`).
 */
export async function searchWorkspaceFiles(query: string, limit = 50): Promise<string[]> {
  return searchWorkspaceFilePaths(query, { limit, apiLimit: Math.max(limit, 100) });
}

// ── Hook ─────────────────────────────────────────────────────────────────

export function useWorkspaceSearch(
  query: string,
  options?: UseWorkspaceSearchOptions,
): WorkspaceSearchState {
  const scope = useFilesScope();
  const { projectId, sessionId } = useSessionIds();
  const {
    debounceMs = 150,
    maxResults = 50,
    maxTextResults = 50,
    contentSearchPrefix = '>',
    apiLimit = 100,
    minQueryLength = 1,
  } = options ?? {};

  const [results, setResults] = useState<FileSearchResult[]>([]);
  const [textResults, setTextResults] = useState<FindMatch[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [searchedQuery, setSearchedQuery] = useState('');

  const trimmed = query.trim();
  const isContentSearch = trimmed.startsWith(contentSearchPrefix);
  const effectiveQuery = isContentSearch
    ? trimmed.slice(contentSearchPrefix.length).trim()
    : trimmed;

  // Debounced search effect
  useEffect(() => {
    if (!effectiveQuery || effectiveQuery.length < minQueryLength) {
      setResults([]);
      setTextResults([]);
      setSearchedQuery('');
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    const owner = projectId && sessionId ? { projectId, sessionId } : undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        if (isContentSearch) {
          const matches = await searchWorkspaceText(effectiveQuery, owner);
          if (!cancelled) {
            setTextResults(matches.slice(0, maxTextResults));
            setResults([]);
            setSearchedQuery(effectiveQuery);
            setIsLoading(false);
          }
        } else {
          const fileResults = await searchWorkspaceFileEntries(effectiveQuery, {
            limit: maxResults,
            apiLimit,
          }, owner);

          if (!cancelled) {
            setResults(fileResults.slice(0, maxResults));
            setTextResults([]);
            setSearchedQuery(effectiveQuery);
            setIsLoading(false);
          }
        }
      } catch {
        if (!cancelled) {
          setResults([]);
          setTextResults([]);
          setIsLoading(false);
        }
      }
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      cancelled = true;
    };
  }, [
    effectiveQuery,
    isContentSearch,
    debounceMs,
    maxResults,
    maxTextResults,
    apiLimit,
    minQueryLength,
    scope,
    projectId,
    sessionId,
  ]);

  const hasResults = results.length > 0 || textResults.length > 0;

  return useMemo(
    () => ({
      results,
      textResults,
      isLoading,
      searchedQuery,
      isContentSearch,
      effectiveQuery,
      hasResults,
    }),
    [results, textResults, isLoading, searchedQuery, isContentSearch, effectiveQuery, hasResults],
  );
}
