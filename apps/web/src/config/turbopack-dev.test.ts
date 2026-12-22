import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { turbopackDevSettings } from './turbopack-dev';

const LAZY = {
  turbopackLazyDynamicImports: true,
  turbopackLazyDynamicImportsSSR: true,
  turbopackPluginRuntimeStrategy: 'workerThreads',
} as const;

test('next dev compiles import() targets on first use, unless KORTIX_TURBOPACK_LAZY=off', () => {
  expect(turbopackDevSettings(true, undefined)).toEqual(LAZY);
  expect(turbopackDevSettings(true, '')).toEqual(LAZY);
  expect(turbopackDevSettings(true, 'off')).toEqual({});
});

test('next build gets none of the dev settings', () => {
  expect(turbopackDevSettings(false, undefined)).toEqual({});
  expect(turbopackDevSettings(false, 'on')).toEqual({});
});

test('next.config.ts and the dev script apply them', () => {
  const config = readFileSync(new URL('../../next.config.ts', import.meta.url), 'utf8');
  expect(config).toContain('...turbopackDevSettings(phase === PHASE_DEVELOPMENT_SERVER)');
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  expect(scripts.dev).toContain('TURBO_TASKS_AVAILABLE_PARALLELISM=${TURBO_TASKS_AVAILABLE_PARALLELISM:-4}');
});
