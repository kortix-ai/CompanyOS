const { test, expect } = require('bun:test');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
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

/** What one uncaught main-process error sends to the error tracker. */
function reportUncaught(error) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-crash-'));
  const before = process.listeners('uncaughtExceptionMonitor');
  const events = [];
  try {
    setupCrashTelemetry({
      app: { getAppPath: () => '/app', getPath: () => dir, getVersion: () => '1.2.3' },
      channel: 'stable',
      dsn: 'https://public@example.test/1',
      sentry: { init: () => {}, captureException: (event) => events.push(event) },
    });
    const monitor = process.listeners('uncaughtExceptionMonitor').find((listener) => !before.includes(listener));
    monitor(error);
    process.off('uncaughtExceptionMonitor', monitor);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return events[0];
}

test('an uncaught main-process error is reported with its code and where it was thrown', () => {
  const error = Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' });
  error.stack = `Error: ${error.message}\n    at FSWatcher.onchange (node:internal/fs/watchers:269:21)\n    at adoptHome (/app/src/computer-tray.js:241:26)`;
  const event = reportUncaught(error);
  expect(event.message).toBe('desktop main: Error EPERM');
  expect(event.stack).toBe(
    'Error: desktop main: Error EPERM\n    at FSWatcher.onchange (node:internal/fs/watchers:269:21)\n    at adoptHome (/app/src/computer-tray.js:241:26)',
  );
});

test('the report never carries the text of the error', () => {
  const error = new Error('could not open /home/ada/plan.txt\n    at secret (/home/ada/notes.js:1:1)\n    at /home/ada/plan node:x');
  error.code = 'no /home/ada';
  error.stack = `Error: ${error.message}\n    at openLogs (/app/src/computer-tray.js:402:24)`;
  error.message = 'changed after the stack was captured';
  const event = reportUncaught(error);
  expect(event.message).toBe('desktop main: Error');
  expect(event.stack).toBe('Error: desktop main: Error\n    at openLogs (/app/src/computer-tray.js:402:24)');
});

// A failed async file read has no frames: the reporter's own would point at the wrong file.
test('an error without frames is reported without frames', () => {
  const event = reportUncaught(Object.assign(new Error('ENOENT'), { code: 'ENOENT', stack: 'Error: ENOENT' }));
  expect(event.message).toBe('desktop main: Error ENOENT');
  expect(event.stack).not.toContain(' at ');
});

test.each([['a thrown string'], [undefined], [null]])('a thrown %p that is no error still reports', (thrown) => {
  expect(reportUncaught(thrown).message).toBe('desktop main: uncaught exception');
});

// The terminal or app that started Kortix can go away first. A real process: only
// a real closed pipe raises EPIPE. Node swallows the first failed write, not the next.
test('the app keeps running when nothing reads its output any more', async () => {
  const child = spawn('node', ['-e', `
    require('./crash-telemetry').ignoreClosedOutput();
    process.stdin.once('data', () => {
      setInterval(() => { console.log('out'); console.warn('err'); }, 5);
      setTimeout(() => process.exit(0), 100);
    });
    console.log('ready');
  `], { cwd: __dirname });
  await once(child.stdout, 'data');
  child.stdout.destroy();
  child.stderr.destroy();
  child.stdin.write('go');
  const [code] = await once(child, 'exit');
  expect(code).toBe(0);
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
