'use client';

import { useUserPreferencesStore } from '../../internal/stores/user-preferences-store';

export function contextRingVisible(showContextRing: boolean | undefined): boolean {
  return showContextRing === true;
}

export function useContextRingVisible(): boolean {
  return useUserPreferencesStore((s) => contextRingVisible(s.preferences.showContextRing));
}
