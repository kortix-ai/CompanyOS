/**
 * Captured Library previews (`components/artifacts/library-thumbnail.tsx`),
 * by preview key, oldest first: a decoded 56pt picture each. In memory for
 * the app session; sign-out clears them (`resetUserStores`). Its own module so
 * the auth hook can clear it without loading the thumbnail's WebView.
 */
import type { ImageRef } from 'expo-image';

function isAndroidRuntime(): boolean {
  try {
    // Loaded lazily so pure unit tests (Bun) can import this module without
    // mocking `react-native`.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

const snapshots = new Map<string, ImageRef>();
export const MAX_SNAPSHOTS = isAndroidRuntime() ? 20 : 100;

export function librarySnapshot(key: string): ImageRef | undefined {
  return snapshots.get(key);
}

export function rememberLibrarySnapshot(key: string, picture: ImageRef) {
  snapshots.delete(key);
  snapshots.set(key, picture);
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
}

export function clearLibrarySnapshots() {
  snapshots.clear();
}
