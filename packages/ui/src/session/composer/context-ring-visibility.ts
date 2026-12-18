'use client';

import { useFeatureFlag } from '@kortix/sdk/react';

import { useUserPreferencesStore } from '../../internal/stores/user-preferences-store';

/**
 * The composer's chat memory ring. With `simple_workspace` on it is opt-in
 * (Settings › Appearance, `showContextRing`); with the flag off it always shows.
 */
export function contextRingVisible(simpleWorkspace: boolean, showContextRing: boolean | undefined): boolean {
  return !simpleWorkspace || showContextRing === true;
}

/** `simple`: the flag, so the ring's card can use its plain wording. */
export function useContextRingVisible(projectId: string | null | undefined): { visible: boolean; simple: boolean } {
  const simple = useFeatureFlag(projectId ?? null, 'simple_workspace').enabled;
  const show = useUserPreferencesStore((s) => s.preferences.showContextRing);
  return { visible: contextRingVisible(simple, show), simple };
}
