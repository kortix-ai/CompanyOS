/** Decisions for the two launch-time updates: over the air, and Google Play. */

/** A slow download never holds the launch longer than this. */
export const LAUNCH_INSTALL_TIMEOUT_MS = 8_000;

export interface LaunchInstallInput {
  /** Over-the-air updates run in this build (off in Expo Go and dev builds). */
  enabled: boolean;
  /** The launch check found an update, or already downloaded it. */
  updateFound: boolean;
  /** The first screen is on: from here the app is never reloaded. */
  splashHidden: boolean;
  /** JS restarts since the cold start. One install per launch, so no loop. */
  restartCount: number;
  /** A link or a notification opened the app: go straight to its target. */
  openedFromOutside: boolean;
}

/** Install the found update now, while the launch screen still covers the app. */
export function shouldInstallAtLaunch(input: LaunchInstallInput): boolean {
  return (
    input.enabled &&
    input.updateFound &&
    !input.splashHidden &&
    input.restartCount === 0 &&
    !input.openedFromOutside
  );
}

const PROMPT_AGAIN_MS = 7 * 24 * 60 * 60 * 1000;

export interface PlayPromptRecord {
  versionCode: number;
  at: number;
}

/** One Play dialog per version, then again after a week. */
export function shouldPromptPlayUpdate(
  info: { available: boolean; versionCode: number },
  last: PlayPromptRecord | null,
  now: number
): boolean {
  if (!info.available) return false;
  return last?.versionCode !== info.versionCode || now - last.at >= PROMPT_AGAIN_MS;
}
