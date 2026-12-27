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
    'Error: desktop main: Error EPERM\n    at FSWatcher.onchange (node:internal/fs/watchers:269:21)\n    at adoptHome (app:///src/computer-tray.js:241:26)',
  );
});

const hostileText = [
  'could not open /home/ada/plan.txt',
  '    at /home/ada/notes.js:1:1',
  '    at /app-private/ada.txt:1:1',
  '    at node: ada wrote this',
  '    at ada wrote this (/app/src/main.js:1:1)',
  '    at load (/home/ada/p.js) from /app/src/main.js:1:1',
  '    at load (/app/../home/ada/plan.js:1:1)',
  '    at load (app:///home/ada/plan.js:1:1)',
  '    at load (app:/app://///home/ada/plan.js:1:1)',
  '    at load (node:../home/ada/plan:1:1)',
].join('\n');

test.each([
  ['as thrown', hostileText],
  ['changed after the stack was captured', 'other text'],
])('the report never carries the text of the error, %s', (_case, message) => {
  const event = reportUncaught({
    name: 'Error',
    code: 'no /home/ada',
    message,
    stack: `Error: ${hostileText}\n    at openLogs (/app/src/computer-tray.js:402:24)`,
  });
  expect(event.message).toBe('desktop main: Error');
  expect(event.stack).toBe('Error: desktop main: Error\n    at openLogs (app:///src/computer-tray.js:402:24)');
});

// Text in the message can also be a perfect stack line; it goes with the message.
test('a stack line quoted in the text of the error is not a frame', () => {
  const message = 'agent failed:\n    at ada (/app/src/ada.js:1:1)';
  const event = reportUncaught({ name: 'Error', message, stack: `Error: ${message}\n    at run (/app/src/computer.js:5:5)` });
  expect(event.stack).toBe('Error: desktop main: Error\n    at run (app:///src/computer.js:5:5)');
});

test('every shape of a real stack line is kept', () => {
  const frames = [
    'at Object.flush [as run] (/app/src/a.js:1:2)',
    'at new Store (/app/src/a.js:1:2)',
    'at async Object.load (/app/node_modules/.pnpm/x@1.0.0/x-y/z.js:1:2)',
    'at async /app/src/a.js:1:2',
    'at /app/src/a.js:1:2',
    'at Timeout.<anonymous> (node:internal/timers:1:2)',
    'at Object..js (node:internal/modules/cjs/loader:1:2)',
    'at #flush (/app/src/a.js:1:2)',
    'at get origin (/app/src/a.js:1:2)',
    'at Store.[Symbol.iterator] (/app/src/a.js:1:2)',
  ].map((frame) => `    ${frame}`).join('\n');
  const event = reportUncaught({ name: 'Error', message: 'x', stack: `Error: x\n${frames}` });
  expect(event.stack).toBe(`Error: desktop main: Error\n${frames.replaceAll('/app/', 'app:///')}`);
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
