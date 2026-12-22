import { expect, test } from 'bun:test';

import { turbopackDevSettings } from './turbopack-dev';

const LAZY = {
  turbopackLazyDynamicImportsSSR: true,
  turbopackPluginRuntimeStrategy: 'workerThreads',
} as const;

test('next dev compiles server-side import() targets on first use, unless KORTIX_TURBOPACK_LAZY=off', () => {
  expect(turbopackDevSettings(true, undefined)).toEqual(LAZY);
  expect(turbopackDevSettings(true, '')).toEqual(LAZY);
  expect(turbopackDevSettings(true, 'off')).toEqual({});
});

test('next build gets none of the dev settings', () => {
  expect(turbopackDevSettings(false, undefined)).toEqual({});
  expect(turbopackDevSettings(false, 'on')).toEqual({});
});
