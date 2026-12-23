const { test, expect } = require('bun:test');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setupCrashTelemetry } = require('./crash-telemetry');

test('reports sanitized renderer failure with release and writes a private local log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-crash-'));
  const events = [];
  let options;
  try {
    const report = setupCrashTelemetry({
      app: { getPath: () => dir, getVersion: () => '1.2.3' },
      channel: 'stable',
      dsn: 'https://public@example.test/1',
      sentry: { init: (value) => { options = value; }, captureException: (error) => events.push(error) },
    });
    report('renderer', 'crashed (exit 1)');
    expect(options.release).toBe('kortix-desktop@1.2.3');
    expect(options.sendDefaultPii).toBe(false);
    expect(options.integrations([{ name: 'SentryMinidump' }, { name: 'OnUncaughtException' }, { name: 'NormalizePaths' }, { name: 'FunctionToString' }])).toEqual([{ name: 'NormalizePaths' }, { name: 'FunctionToString' }]);
    expect(events[0].message).toBe('desktop renderer: crashed (exit 1)');
    expect(readFileSync(join(dir, 'crashes.log'), 'utf8')).toContain('1.2.3 desktop renderer: crashed (exit 1)');
    expect(setupCrashTelemetry({ app: {}, dsn: '' })).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The error triage reads environment `prod`, the name the web app reports.
test.each([
  ['stable', 'prod'],
  ['staging', 'staging'],
  ['dev', 'dev'],
  [undefined, 'dev'], // `electron .` and a local `pnpm pack`: no baked channel
])('a build on channel %p reports environment %p', (channel, environment) => {
  let options;
  setupCrashTelemetry({
    app: { getPath: () => tmpdir(), getVersion: () => '1.2.3' },
    channel,
    dsn: 'https://public@example.test/1',
    sentry: { init: (value) => { options = value; } },
  });
  expect(options.environment).toBe(environment);
});

test('packaging stops without a DSN, and electron-builder.yml bakes one', () => {
  const requireCrashDsn = require('../scripts/require-crash-dsn');
  const build = (metadata) => () => requireCrashDsn({ packager: { info: { metadata } } });
  expect(build({})).toThrow('kortixDesktopSentryDsn');
  expect(build({ kortixDesktopSentryDsn: '' })).toThrow('kortixDesktopSentryDsn');

  const config = Bun.YAML.parse(readFileSync(join(__dirname, '../electron-builder.yml'), 'utf8'));
  expect(require.resolve(join(__dirname, '..', config.beforePack))).toBe(require.resolve('../scripts/require-crash-dsn'));
  expect(build(config.extraMetadata)).not.toThrow();
});
