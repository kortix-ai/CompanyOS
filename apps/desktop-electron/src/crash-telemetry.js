const fs = require('node:fs');
const path = require('node:path');

// One whole stack line in Node or in the app. A line of prose never fits it, and `..` cannot leave the app.
const FRAME = /^ +at (?:async )?(?:(?:new |get |set )?[\w$.<>#[\]]+(?: \[as [\w$.<>]+\])? \()?(?:app:\/\/\/|node:)(?!.*\.\.)[\w./\\@+-]+:\d+:\d+\)?$/gm;

// The Sentry-compatible DSN is public (not a credential). Package it for installed
// apps, which do not inherit the build runner's environment.
function setupCrashTelemetry({ app, channel, dsn, sentry }) {
  if (!dsn) return null;
  sentry ||= require('@sentry/electron/main');
  const log = path.join(app.getPath('userData'), 'crashes.log');
  sentry.init({
    dsn,
    release: `kortix-desktop@${app.getVersion()}`,
    // The names the web app reports. A local build has no baked channel.
    environment: channel === 'stable' ? 'prod' : channel || 'dev',
    sendDefaultPii: false,
    // Do not upload native minidumps, screenshots, breadcrumbs or user paths:
    // NormalizePaths strips the install path (a user name on Windows) from stack frames.
    integrations: (defaults) => defaults.filter(({ name }) => ['FunctionToString', 'LinkedErrors', 'NormalizePaths'].includes(name)),
  });
  function report(kind, detail, frames) {
    const message = `desktop ${kind}: ${detail}`;
    try {
      fs.appendFileSync(log, `${new Date().toISOString()} ${app.getVersion()} ${message}\n`, { mode: 0o600 });
    } catch { /* telemetry must never prevent crash recovery */ }
    const crash = new Error(message);
    if (frames !== undefined) crash.stack = `Error: ${message}\n${frames}`;
    sentry.captureException(crash);
  }
  process.on('uncaughtExceptionMonitor', (error) => {
    // The name, the code and the frames say what failed. The text stays out: it can
    // hold a user path. FRAME covers text that changed after the stack was captured.
    const label = [error?.name, error?.code].filter((part) => typeof part === 'string' && /^\w+$/.test(part));
    const frames = String(error?.stack ?? '')
      .replace(String(error?.message), '')
      .replaceAll('app:///', ' ') // only the next line may mark a path as the app's
      .replaceAll(`${app.getAppPath()}${path.sep}`, 'app:///')
      .match(FRAME) ?? [];
    report('main', label.join(' ') || 'uncaught exception', frames.join('\n'));
  });
  return report;
}

// The terminal or app that started Kortix can be gone. Without a listener, console
// writes then raise an uncaught EPIPE, and Electron shows a crash dialog.
function ignoreClosedOutput() {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}

module.exports = { ignoreClosedOutput, setupCrashTelemetry };
