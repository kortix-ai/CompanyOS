import { describe, expect, test } from 'bun:test';

import { shouldInstallAtLaunch, shouldPromptPlayUpdate } from './launch-update';

describe('shouldInstallAtLaunch', () => {
  const found = {
    enabled: true,
    updateFound: true,
    splashHidden: false,
    restartCount: 0,
    openedFromOutside: false,
  };

  test('installs an update found while the splash is up', () => {
    expect(shouldInstallAtLaunch(found)).toBe(true);
  });

  test.each([
    ['updates are off', { enabled: false }],
    ['nothing was found', { updateFound: false }],
    ['the first screen is already on', { splashHidden: true }],
    ['this launch already restarted once', { restartCount: 1 }],
    ['a link or notification opened the app', { openedFromOutside: true }],
  ])('leaves the launch alone when %s', (_name, change) => {
    expect(shouldInstallAtLaunch({ ...found, ...change })).toBe(false);
  });
});

describe('shouldPromptPlayUpdate', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const info = { available: true, versionCode: 42 };

  test('asks once per version, and again after a week', () => {
    expect(shouldPromptPlayUpdate(info, null, 0)).toBe(true);
    expect(shouldPromptPlayUpdate(info, { versionCode: 42, at: 0 }, 6 * DAY)).toBe(false);
    expect(shouldPromptPlayUpdate(info, { versionCode: 42, at: 0 }, 7 * DAY)).toBe(true);
    expect(shouldPromptPlayUpdate(info, { versionCode: 41, at: 0 }, DAY)).toBe(true);
  });

  test('never asks when Play has nothing', () => {
    expect(shouldPromptPlayUpdate({ available: false, versionCode: 42 }, null, 0)).toBe(false);
  });
});
