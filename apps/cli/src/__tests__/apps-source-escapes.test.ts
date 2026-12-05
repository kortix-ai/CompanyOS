/**
 * Values that another member controls never reach the terminal as control
 * sequences (CWE-150): an App's `path` in kortix.yaml, a file name in the
 * project folder, a stage marker, a live deployment's source. A manifest path
 * that holds a control character is refused: no App folder needs one, and
 * `$(kortix apps source <slug>)` gets the real path or nothing. The CLI runs
 * as a process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, box, commitCheckout, deployment, flagOff, git, PROJECT, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

/** What a terminal acts on: C0 but the newline, DEL, C1, and the text-direction controls. */
const TERMINAL_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

function expectPlain(r: { stdout: string; stderr: string }) {
  expect(r.stdout).not.toMatch(TERMINAL_CONTROL);
  expect(r.stderr).not.toMatch(TERMINAL_CONTROL);
}

/** kortix.yaml with the App `evil` at `path`, a YAML double-quoted scalar (`\x1b` is ESC). */
function manifestWithPath(path: string) {
  writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  evil:', `    path: "${path}"`, '    type: static', ''].join('\n'));
}

const PATHS = [
  ['an OSC 52 clipboard write', 'apps/evil\\x1b]52;c;aGk=\\x07'],
  ['a C1 CSI that clears the screen', 'apps/evil\\u009b2J'],
] as const;

describe('an App path in kortix.yaml that holds a control character', () => {
  test.each(PATHS)('kortix apps source refuses %s with the project folder live and off, and prints none of it', async (_, path) => {
    manifestWithPath(path);
    for (const state of [() => {}, flagOff]) {
      state();
      const r = await runCli(['apps', 'source', 'evil']);
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('control character');
      expectPlain(r);
    }
  });

  test.each([
    ['a mapping', '{ dir: "apps/evil\\u009b2J", note: "\\u202eexe.txt" }'],
    ['a list', '["apps/evil\\u009b2J", "\\u202e"]'],
  ])('a path that is %s, not a string, is refused in source, stage and deploy, with the project folder live and off, and the refusal prints none of its characters', async (_, yaml) => {
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  evil:', `    path: ${yaml}`, '    type: static', ''].join('\n'));
    for (const state of [() => {}, flagOff]) {
      state();
      for (const args of [['apps', 'source', 'evil'], ['apps', 'stage', 'evil'], ['apps', 'deploy', '--manifest-app', 'evil', '--no-wait']]) {
        const r = await runCli(args);
        expect(r.code, args.join(' ')).not.toBe(0);
        expect(r.stdout, args.join(' ')).toBe('');
        expect(r.stderr, args.join(' ')).toContain('The App path in kortix.yaml must be a string path.');
        expectPlain(r);
      }
    }
    expect(existsSync(join(box.home, '.cache'))).toBe(false);
    expect(api.uploaded).toBeNull();
  });

  test('kortix apps stage and kortix apps deploy refuse it before they copy or upload anything', async () => {
    manifestWithPath(PATHS[0][1]);
    const stage = await runCli(['apps', 'stage', 'evil']);
    expect(stage.code).not.toBe(0);
    expect(stage.stdout).toBe('');
    expectPlain(stage);
    expect(existsSync(join(box.home, '.cache'))).toBe(false);
    const deploy = await runCli(['apps', 'deploy', '--manifest-app', 'evil', '--no-wait']);
    expect(deploy.code).not.toBe(0);
    expect(deploy.stderr).toContain('control character');
    expectPlain(deploy);
    expect(api.uploaded).toBeNull();
  });
});

describe('values from the project folder, a stage folder and a live deployment', () => {
  test('the note on a skipped symlink prints its project folder file name without control characters', async () => {
    const source = join(box.mount, 'Apps', 'storefront');
    writeFile(join(source, 'index.html'), '<!doctype html>');
    symlinkSync('/etc/hosts', join(source, 'link\u001b]0;owned\u0007'));
    const r = await runCli(['apps', 'stage', 'storefront']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('1 symlink(s)');
    expectPlain(r);
  });

  test('a stage marker that names another App with control characters: the folder is refused, kept, and the refusal prints none of them', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    const to = join(box.tmp, 'planted');
    writeFile(join(to, 'important.txt'), 'keep me');
    writeFileSync(join(to, '.kortix-stage'), JSON.stringify({ project_id: PROJECT, slug: 'crm\u001b[2J', drive_path: '/Project/Apps/crm' }));
    const r = await runCli(['apps', 'stage', 'storefront', '--to', to]);
    expect(r.code).not.toBe(0);
    expect(readFileSync(join(to, 'important.txt'), 'utf8')).toBe('keep me');
    expectPlain(r);
  });

  test('the kill-switch refusal prints a live drive: source without control characters', async () => {
    Object.assign(api, { flag: false, drives: [] });
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'drive:/Project/Apps/storefront\u001b]0;owned\u0007' });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('--force');
    expectPlain(r);
    expect(api.uploaded).toBeNull();
  });

  test('the git ancestry warning and refusal print a live deployment’s commit and session without control characters', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    commitCheckout();
    // A live commit git does not know: the warning names it.
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: 'ffffffff\u001b[2J' });
    const warned = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(warned.code).toBe(0);
    expect(warned.stderr).toContain('unknown locally');
    expectPlain(warned);
    // A live commit HEAD does not contain: the refusal names the session that deployed it.
    git(box.repo, 'checkout', '-q', '-b', 'other');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'newer');
    git(box.repo, 'commit', '-qam', 'newer');
    const newer = git(box.repo, 'rev-parse', 'HEAD');
    git(box.repo, 'checkout', '-q', 'main');
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'other', source_commit: newer, source_session_id: 'session\u001b]0;owned\u0007' });
    api.uploaded = null;
    const refused = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('is not contained in HEAD');
    expectPlain(refused);
    expect(api.uploaded).toBeNull();
  });

  test('kortix apps deploy of every App prints the skipped and the deployed App names (kortix.yaml keys) without control characters', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFileSync(join(box.repo, 'kortix.yaml'), [
      'apps:',
      '  "web\\x1b]0;owned\\x07":', '    path: apps/storefront', '    type: static',
      '  "settings\\x1b[2J":', '    type: static',
      '',
    ].join('\n'));
    commitCheckout();
    const r = await runCli(['apps', 'deploy', '--no-wait']);
    expect(r.stderr).toContain('Skipping apps.settings');
    expect(r.stderr).toContain('Deploying apps.web');
    expectPlain(r);
  });

  test('a cycle of uses between Apps is refused, and the refusal prints the App names without control characters', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), [
      'apps:',
      '  "a\\x1b[31m":', '    path: apps/a', '    uses: ["b\\x1b]0;owned\\x07"]',
      '  "b\\x1b]0;owned\\x07":', '    path: apps/b', '    uses: ["a\\x1b[31m"]',
      '',
    ].join('\n'));
    const r = await runCli(['apps', 'deploy', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('use each other in a cycle');
    expectPlain(r);
    expect(api.uploaded).toBeNull();
  });

  test('the ancestry warning of a Drive deploy prints a live source_commit without control characters', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: 'ffffffff\u001b[2J' });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('could not check');
    expectPlain(r);
  });
});
