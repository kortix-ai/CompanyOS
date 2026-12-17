/**
 * Which artifact the viewer sheet shows (`ArtifactViewerSheet`, mounted once
 * in the project screen). The Artifacts page rows and a session's `show` rows
 * and message links all open HERE, so the page or the thread stays mounted
 * underneath and the sheet's X returns to the same place.
 *
 * `projectId` is the project whose viewer is mounted: a link opens here only
 * when it names an artifact of that project (`openArtifactLink`).
 *
 * Holds ids and a title only, never the signed `view_url`: the sheet reads the
 * artifact itself, so a reopened artifact always gets a fresh URL.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

function parseSavedViewers(persisted: unknown): Record<string, ArtifactViewerTarget> {
  if (!persisted || typeof persisted !== 'object') return {};
  const byUser = (persisted as { byUser?: unknown }).byUser;
  if (!byUser || typeof byUser !== 'object' || Array.isArray(byUser)) return {};
  const parsed: Record<string, ArtifactViewerTarget> = {};
  for (const [userId, raw] of Object.entries(byUser)) {
    if (!raw || typeof raw !== 'object') return {};
    const { projectId, artifactId, title } = raw as Record<string, unknown>;
    if (typeof projectId !== 'string' || projectId.length === 0) return {};
    if (typeof artifactId !== 'string' || artifactId.length === 0) return {};
    if (title !== undefined && typeof title !== 'string') return {};
    parsed[userId] = title === undefined ? { projectId, artifactId } : { projectId, artifactId, title };
  }
  return parsed;
}

export interface ArtifactViewerTarget {
  projectId: string;
  artifactId: string;
  /** Shown in the title row until the artifact loads. */
  title?: string;
}

interface ArtifactViewerState {
  /** The project whose viewer is mounted, or null outside a project. */
  projectId: string | null;
  target: ArtifactViewerTarget | null;
  userId: string | null;
  byUser: Record<string, ArtifactViewerTarget>;
  bind: (userId: string | null, projectId: string) => void;
  reset: () => void;
  setProjectId: (projectId: string | null) => void;
  open: (target: ArtifactViewerTarget) => void;
  close: () => void;
}

export const useArtifactViewerStore = create<ArtifactViewerState>()(
  persist(
    (set) => ({
      projectId: null,
      target: null,
      userId: null,
      byUser: {},
      bind: (userId, projectId) =>
        set((state) => {
          const saved = userId ? state.byUser[userId] : undefined;
          const target = saved?.projectId === projectId ? saved : null;
          // An explicit project switch ends the old viewer, not an app restart.
          const byUser =
            userId && saved && !target
              ? Object.fromEntries(Object.entries(state.byUser).filter(([id]) => id !== userId))
              : state.byUser;
          return { userId, projectId, target, byUser };
        }),
      setProjectId: (projectId) => set({ projectId }),
      open: (target) =>
        set((state) => ({
          target,
          byUser: state.userId ? { ...state.byUser, [state.userId]: target } : state.byUser,
        })),
      close: () =>
        set((state) => ({
          target: null,
          byUser: Object.fromEntries(
            Object.entries(state.byUser).filter(([id]) => id !== state.userId)
          ),
        })),
      reset: () => set({ projectId: null, userId: null, target: null, byUser: {} }),
    }),
    {
      name: 'kortix.artifactViewer',
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (state) => ({ byUser: state.byUser }),
      merge: (persisted, current) => ({
        ...current,
        byUser: parseSavedViewers(persisted),
      }),
    }
  )
);
