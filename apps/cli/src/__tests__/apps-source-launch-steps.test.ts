/**
 * The next steps `kortix apps launch` prints (Config Volume Plan P6.3). With
 * the project folder live, the App's code stays in the project folder, which
 * every session of the workspace mounts and which has a size cap: the steps
 * install and build in the stage folder, a copy outside it. `kortix apps
 * source` and `stage` find kortix.yaml only from the checkout, so a step that
 * works in the stage folder enters it in a subshell. Where the files go:
 * apps-source-launch.test.ts. The CLI runs as a process
 * (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { APP_TEMPLATES } from '@kortix/shared/app-templates';
import { box, CLI_ENTRY, cliEnv, drivesCalls, flagOff, PROJECT, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

const nextSteps = async (template: string) => {
  const r = await runCli(['apps', 'launch', '--template', template, '--no-deploy', '--json']);
  expect(r.code).toBe(0);
  return (JSON.parse(r.stdout) as { next_steps: string[] }).next_steps;
};

/** The folder each `cd` of the steps enters. */
const entered = (steps: string[]) => steps.flatMap((line) => [...line.matchAll(/\bcd\s+("[^"]*"|[^\s;&|)]+)/g)].map((match) => match[1]!));

describe('kortix apps launch: the next steps it prints (--json next_steps)', () => {
  test.each(Object.keys(APP_TEMPLATES))('live, every template (%s): each step runs from the checkout and enters only the stage folder, in a subshell; no step names the checkout copy, which is older than the project folder', async (name) => {
    const slug = APP_TEMPLATES[name]!.defaultName;
    for (const line of await nextSteps(name)) {
      // `cd` only as the first command of a subshell, into the stage folder this step asked for.
      for (const match of line.matchAll(/(^|.)\bcd\s+("[^"]*"|\S+)/g)) {
        expect(match[1], line).toBe('(');
        expect(match[2], line).toBe('"$BUILD"');
      }
      if (line.includes('$BUILD')) expect(line.indexOf(`BUILD="$(kortix apps stage ${slug})" && `), line).toBeGreaterThanOrEqual(0);
      if (line.includes('$BUILD')) expect(line.indexOf(`BUILD="$(kortix apps stage ${slug})"`), line).toBeLessThan(line.indexOf('"$BUILD"'));
      // No kortix call in the stage folder: it holds no kortix.yaml.
      for (const subshell of line.matchAll(/\(cd [^)]*\)/g)) expect(subshell[0], line).not.toContain('kortix ');
      expect(line).not.toMatch(new RegExp(`(^|[\\s'"])apps/${slug}\\b`));
    }
  });

  test('flag off, convex: the steps install in apps/backend of the checkout, as before', async () => {
    flagOff();
    const steps = await nextSteps('convex');
    expect(new Set(entered(steps))).toEqual(new Set(['apps/backend']));
    expect(steps[0]).toStartWith('mkdir -p apps/backend && cd apps/backend && npm i convex@');
    expect(drivesCalls()).toHaveLength(0);
  });
});

/**
 * The steps as a session runs them: in order, in one shell that starts in the
 * checkout, with the user's edit of the code before the last step, which
 * pushes it. `kortix` is the real CLI against the fake API, but `kortix apps
 * auth-env` prints two synthetic lines (the fake API has no App to sign in
 * to). `npm` and `npx` record the folder they run in and what they get.
 */
async function runSteps(steps: string[], edit: string) {
  const bin = join(box.tmp, 'bin');
  const log = join(box.tmp, 'steps.log');
  writeFile(join(bin, 'kortix'), [
    '#!/bin/sh',
    `case "$1 $2" in 'apps auth-env') printf 'KORTIX_ISSUER=https://issuer.example.test\\nKORTIX_AUDIENCE=app-1\\n'; exit 0 ;; esac`,
    `exec '${process.execPath}' '${CLI_ENTRY}' "$@" --project '${PROJECT}'`,
    '',
  ].join('\n'));
  writeFile(join(bin, 'npm'), [
    '#!/bin/sh',
    `echo "npm $* @ $(pwd -P)" >> '${log}'`,
    "printf '{}' > package.json; printf '{}' > package-lock.json; mkdir -p node_modules/convex",
    '',
  ].join('\n'));
  writeFile(join(bin, 'npx'), [
    '#!/bin/sh',
    `if [ "$2 $3" = 'env set' ]; then value=$(cat); else value=; fi`,
    `echo "npx $* <$value> @ $(pwd -P) url=$CONVEX_SELF_HOSTED_URL key=$CONVEX_SELF_HOSTED_ADMIN_KEY code=$(ls convex 2>/dev/null)" >> '${log}'`,
    '',
  ].join('\n'));
  for (const file of ['kortix', 'npm', 'npx']) chmodSync(join(bin, file), 0o755);
  // Every step but the one in the Apps tab, with the URL the user fills in.
  const commands = steps.filter((step) => !step.includes('→')).map((step) => step.replace(/<[\w-]+ URL>/, 'https://backend.example.test'));
  const script = [
    ...commands.slice(0, -1),
    `mkdir -p '${dirname(edit)}' && printf 'export {}' > '${edit}'`,
    commands.at(-1)!,
    'pwd -P',
  ].flatMap((command) => [command, 'status=$?; [ "$status" -eq 0 ] || exit "$status"']).join('\n');
  const proc = Bun.spawn(['sh', '-c', script], {
    cwd: box.repo,
    env: { ...cliEnv(), PATH: `${bin}:${process.env.PATH}`, BACKEND_ADMIN_KEY: 'synthetic-admin-key' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timeout = setTimeout(() => proc.kill(), 20_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() => clearTimeout(timeout));
  return { code, stdout, stderr, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

describe('kortix apps launch: the next steps, run', () => {
  const live = {
    state: () => {},
    /** npm and the convex CLI run in the stage folder. */
    build: () => join(box.home, '.cache', 'kortix', 'build', 'backend'),
    /** The code stays in the project folder, with its package files and nothing that npm made. */
    code: () => join(box.mount, 'Apps', 'backend'),
    codeHolds: ['convex', 'dashboard', 'package-lock.json', 'package.json'],
    /** The shell is still in the checkout. */
    after: () => box.repo,
  };
  const off = {
    state: flagOff,
    build: () => join(box.repo, 'apps', 'backend'),
    code: () => join(box.repo, 'apps', 'backend'),
    codeHolds: ['convex', 'dashboard', 'node_modules', 'package-lock.json', 'package.json'],
    after: () => join(box.repo, 'apps', 'backend'),
  };

  test.each([['live', live], ['flag off', off]])('%s, convex: the steps run in order in one shell: npm and the convex CLI run in the build folder, package.json lands with the code, and the last step pushes the edit made after the install', async (_state, row) => {
    row.state();
    const steps = await nextSteps('convex');
    const convex = steps[0]!.match(/npm i (convex@[\d.]+)/)![1]!;
    const r = await runSteps(steps, join(row.code(), 'convex', 'hello.ts'));
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(row.after());
    const env = 'url=https://backend.example.test key=synthetic-admin-key';
    expect(r.calls).toEqual([
      `npm i ${convex} @ ${row.build()}`,
      `npx convex env set KORTIX_ISSUER <https://issuer.example.test> @ ${row.build()} ${env} code=`,
      `npx convex env set KORTIX_AUDIENCE <app-1> @ ${row.build()} ${env} code=`,
      `npx ${convex} deploy <> @ ${row.build()} ${env} code=hello.ts`,
    ]);
    expect(readdirSync(row.code()).sort()).toEqual(row.codeHolds);
    expect(existsSync(join(row.build(), 'node_modules', 'convex'))).toBe(true);
  });
});
