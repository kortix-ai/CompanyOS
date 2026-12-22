'use client';

import {
  deleteMemoryStorePage,
  getMemoryStorePage,
  listMemoryStore,
  listMemoryStorePageHistory,
  type MemoryStore,
  type MemoryStorePageInput,
  saveMemoryStorePage,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/** One store's reads, under the project's memory key: a v1 memory write refreshes them too. `agent` names the agent store. */
const storeKey = (projectId: string, store: MemoryStore, agent?: string) =>
  [...qk.project.memory(projectId), 'store', store, agent ?? null] as const;
const pageKey = (projectId: string, store: MemoryStore, name: string, agent?: string) =>
  [...storeKey(projectId, store, agent), 'page', name] as const;

/** A store's index: what agents see on every turn. */
export function useMemoryStoreIndex(projectId: string, store: MemoryStore, agent?: string) {
  return useQuery({
    queryKey: storeKey(projectId, store, agent),
    queryFn: () => listMemoryStore(projectId, store, agent),
    ...contract('inventory'),
  });
}

/** One page with its body and etag; nothing while `name` is null. */
export function useMemoryStorePage(projectId: string, store: MemoryStore, name: string | null, agent?: string) {
  return useQuery({
    queryKey: pageKey(projectId, store, name ?? '', agent),
    queryFn: () => getMemoryStorePage(projectId, store, name ?? '', agent),
    enabled: !!name,
    ...contract('inventory'),
  });
}

/** A page's versions, newest first; nothing while `name` is null. */
export function useMemoryStoreHistory(projectId: string, store: MemoryStore, name: string | null, agent?: string) {
  return useQuery({
    queryKey: [...pageKey(projectId, store, name ?? '', agent), 'history'],
    queryFn: () => listMemoryStorePageHistory(projectId, store, name ?? '', agent),
    enabled: !!name,
    ...contract('inventory'),
  });
}

/** Create or update a page by name (send the page's `etag`); refreshes the index and the page. */
export function useSaveMemoryStorePage(projectId: string, store: MemoryStore, agent?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, input }: { name: string; input: MemoryStorePageInput }) =>
      saveMemoryStorePage(projectId, store, name, input, agent),
    onSuccess: (page) => {
      queryClient.setQueryData(pageKey(projectId, store, page.name, agent), page);
      return queryClient.invalidateQueries({ queryKey: storeKey(projectId, store, agent) });
    },
  });
}

/** Delete a page (send its `etag`); refreshes the index. */
export function useDeleteMemoryStorePage(projectId: string, store: MemoryStore, agent?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, etag }: { name: string; etag: string | null }) =>
      deleteMemoryStorePage(projectId, store, name, agent, etag ?? undefined),
    onSuccess: (_void, { name }) => {
      queryClient.removeQueries({ queryKey: pageKey(projectId, store, name, agent) });
      return queryClient.invalidateQueries({ queryKey: storeKey(projectId, store, agent) });
    },
  });
}
