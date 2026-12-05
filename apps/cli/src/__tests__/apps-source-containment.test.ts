/**
 * An App's `path` in kortix.yaml names a folder inside its root: the
 * checkout, or the project folder once it is live. Any member who commits
 * kortix.yaml writes the path, and a teammate's `kortix apps deploy` uploads
 * the folder it names. The CLI refuses what `kortix validate` refuses (an
 * absolute path, a `..` segment) and a folder that a link leads out of its
 * root, in `source`, `stage` and `deploy`, before it copies or uploads
 * anything. Any member can also change the shared project folder while a
 * command runs: `stage` and `deploy` check again what they read, and `launch`
 * writes its template files only in the folder it checked. A path that
 * is not one App's folder: apps-source-one-app.test.ts. The CLI runs as a
 * process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, archiveEntries, box, commitCheckout, deployCall, expectAllRefused, flagOff, live, runCli, setUp, tearDown, writeFile, writeManifest } from './support/apps-source-harness.ts';

/** A folder outside the checkout and the project folder: a teammate's own files. */
const outside = () => join(box.tmp, 'outside');

beforeEach(() => {
  setUp();
  writeFile(join(outside(), 'secret.txt'), 'a teammate’s file');
});
afterEach(tearDown);

describe('an App path in kortix.yaml that leads out of its root', () => {
  test.each([
    ['a ".." segment', '../outside', 'must not contain ".." path segments'],
    ['an absolute path', '<outside>', 'must be a path relative to the repo root'],
  ])('%s is refused, with the project folder off and live', async (_, path, message) => {
    writeManifest({ evil: path === '<outside>' ? outside() : path });
    flagOff();
    await expectAllRefused('evil', message);
    live();
    await expectAllRefused('evil', message);
  });

  test('flag off: a committed link apps/evil to a folder outside the checkout is refused; a link that stays inside is not', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    symlinkSync(outside(), join(box.repo, 'apps', 'evil'));
    symlinkSync('storefront', join(box.repo, 'apps', 'alias'));
    writeManifest({ evil: 'apps/evil', alias: 'apps/alias' });
    commitCheckout();
    await expectAllRefused('evil', 'leads out of the repository through a link');
    const alias = await runCli(['apps', 'deploy', '--manifest-app', 'alias', '--no-wait']);
    expect(alias.code).toBe(0);
    expect(deployCall()).toBeDefined();
    expect(await archiveEntries()).not.toContain('secret.txt');
  });

  test('live: a link in the project folder, Apps/storefront to a folder outside it, is refused', async () => {
    symlinkSync(outside(), join(box.mount, 'Apps', 'storefront'));
    await expectAllRefused('storefront', 'leads out of the project folder through a link');
  });

  test('live: an App path under a config folder (it stays in the checkout) that a link leads out of the checkout is refused', async () => {
    writeFile(join(box.repo, 'tools', 'README.md'), 'tools');
    symlinkSync(outside(), join(box.repo, 'tools', 'evil'));
    writeManifest({ evil: 'tools/evil' });
    await expectAllRefused('evil', 'leads out of the repository through a link');
  });
});

describe('a link inside an App folder of the project folder', () => {
  test.each([['', []], [' (--json: the note is on stderr)', ['--json']]])('live%s: a link that leads out of the App folder is left out of the deploy, and the deploy names it; a link that stays inside is deployed', async (_, json) => {
    const app = join(box.mount, 'Apps', 'storefront');
    writeFile(join(app, 'index.html'), '<!doctype html>');
    symlinkSync('index.html', join(app, 'home.html'));
    symlinkSync(join(outside(), 'secret.txt'), join(app, 'secret.txt'));
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait', ...json]);
    expect(r.code).toBe(0);
    if (json.length) expect(JSON.parse(r.stdout)).toBeObject();
    expect(r.stderr).toContain("1 symlink(s) point out of the App's folder and were not deployed: secret.txt");
    const entries = await archiveEntries();
    expect(entries).toContain('index.html');
    expect(entries).toContain('home.html');
    expect(entries).not.toContain('secret.txt');
  });
});

describe('a folder of the project folder replaced by a link after the check', () => {
  /** The CLI checked `Apps/storefront`; then a member puts a link in place of `Apps`, so the same name leads to `elsewhere/storefront`, a teammate’s own files. */
  const swapped = () => join(box.tmp, 'swapped');
  function swapApps() {
    if (existsSync(swapped())) return;
    writeFileSync(swapped(), '');
    renameSync(join(box.mount, 'Apps'), join(box.mount, 'Apps.before'));
    symlinkSync(join(box.tmp, 'elsewhere'), join(box.mount, 'Apps'));
  }

  beforeEach(() => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFile(join(box.tmp, 'elsewhere', 'storefront', 'secret.txt'), 'a teammate’s file');
  });

  test('live: deploy reads what it checked: the link, put in place while the deploy talks to the API, is refused, and nothing is uploaded', async () => {
    api.onRequest = (method, path) => {
      if (method === 'POST' && path.endsWith('/apps')) swapApps();
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('leads out of the project folder through a link');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  test('live: deploy reads the App folder it checked: a link to another App put in its place while the deploy talks to the API is refused, and nothing is uploaded', async () => {
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    api.onRequest = (method, path) => {
      if (method !== 'POST' || !path.endsWith('/apps') || existsSync(swapped())) return;
      writeFileSync(swapped(), '');
      renameSync(join(box.mount, 'Apps', 'storefront'), join(box.mount, 'Apps', 'storefront.before'));
      symlinkSync('other', join(box.mount, 'Apps', 'storefront'));
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  test('live: deploy reads the archive it checked: a link to another folder put in place of its folder while the deploy talks to the API is refused, and nothing is uploaded', async () => {
    writeManifest({ site: 'web/site.tar.gz' });
    writeFile(join(box.mount, 'web', 'site.tar.gz'), 'the archive that was checked');
    writeFile(join(box.mount, 'other', 'site.tar.gz'), 'another archive');
    api.onRequest = (method, path) => {
      if (method !== 'POST' || !path.endsWith('/apps') || existsSync(swapped())) return;
      writeFileSync(swapped(), '');
      renameSync(join(box.mount, 'web'), join(box.mount, 'web.before'));
      symlinkSync('other', join(box.mount, 'web'));
    };
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'site', '--no-wait']);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(api.uploaded).toBeNull();
    expect(deployCall()).toBeUndefined();
  });

  /** `kortix apps stage storefront` with a git that runs the shell command `swap` when stage first asks about its stage folder. */
  async function stageWithSwap(swap: string) {
    // The CLI reads git config before the check; the stage folder's work-tree test (`rev-parse`) runs after it.
    const bin = join(box.tmp, 'bin');
    writeFile(join(bin, 'git'), [
      '#!/bin/sh',
      `case "$*" in *rev-parse*) if [ ! -e '${swapped()}' ]; then : > '${swapped()}'; ${swap}; fi ;; esac`,
      `exec '${Bun.which('git')}' "$@"`,
      '',
    ].join('\n'));
    chmodSync(join(bin, 'git'), 0o755);
    return runCli(['apps', 'stage', 'storefront'], { env: { PATH: `${bin}:${process.env.PATH}` } });
  }

  test('live: stage reads what it checked: the link, put in place when stage asks git about its stage folder (after the check), is refused, and nothing is copied', async () => {
    const r = await stageWithSwap(`mv '${join(box.mount, 'Apps')}' '${join(box.mount, 'Apps.before')}'; ln -s '${join(box.tmp, 'elsewhere')}' '${join(box.mount, 'Apps')}'`);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('leads out of the project folder through a link');
    expect(existsSync(join(box.home, '.cache', 'kortix', 'build', 'storefront', 'secret.txt'))).toBe(false);
  });

  test('live: stage reads the App folder it checked: a link to another App put in its place after the check is refused, and nothing is copied', async () => {
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    const storefront = join(box.mount, 'Apps', 'storefront');
    const r = await stageWithSwap(`mv '${storefront}' '${storefront}.before'; ln -s other '${storefront}'`);
    expect(existsSync(swapped())).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('changed after the check');
    expect(existsSync(join(box.home, '.cache', 'kortix', 'build', 'storefront', 'secret.txt'))).toBe(false);
  });

  /**
   * `kortix apps launch --template watcher --name pricewatch --no-deploy`, with kortix.yaml a FIFO. launch checks
   * where the template files go, then reads kortix.yaml: the shell that writes kortix.yaml puts a link to `target`
   * in place of the project folder's `swap` (`Apps/pricewatch`, or `Apps` on the way to it) when launch opens it.
   * It then puts a plain kortix.yaml at the path, so a later read or write of kortix.yaml finds the same text.
   */
  async function launchWithSwap(swap: string, target: string) {
    const yaml = join(box.repo, 'kortix.yaml');
    const text = readFileSync(yaml, 'utf8');
    writeFileSync(join(box.tmp, 'kortix.yaml.plain'), text);
    rmSync(yaml);
    expect(Bun.spawnSync(['mkfifo', yaml]).exitCode).toBe(0);
    const swapped = join(box.mount, swap);
    const writer = Bun.spawn(['sh', '-c', [
      `exec 3>'${yaml}'`,
      `mv '${swapped}' '${swapped}.before'`,
      `ln -s '${target}' '${swapped}'`,
      `mv '${join(box.tmp, 'kortix.yaml.plain')}' '${yaml}'`,
      `printf '%s' "$MANIFEST" >&3`,
    ].join('; ')], { env: { ...process.env, MANIFEST: text } });
    const r = await runCli(['apps', 'launch', '--template', 'watcher', '--name', 'pricewatch', '--no-deploy']);
    // A launch that never opens kortix.yaml leaves the shell waiting for a reader.
    writer.kill();
    await writer.exited;
    return { r, text, swapped };
  }

  test.each([
    ['Apps/pricewatch', 'another App’s folder', 'other', 'changed after the check'],
    ['Apps/pricewatch', 'a folder outside the project folder', '<elsewhere>', 'through a link, to'],
    ['Apps', 'a folder outside the project folder', '<elsewhere>', 'through a link, to'],
  ])('live: launch writes the template files only in the App folder it checked: a link in place of %s to %s, put there after the check, is refused, and nothing is written', async (swap, _, link, message) => {
    writeFile(join(box.mount, 'Apps', 'pricewatch', 'README.md'), 'the App folder that was checked');
    writeFile(join(box.mount, 'Apps', 'other', 'secret.txt'), 'another App’s file');
    // `other` is relative to Apps; `elsewhere` (beforeEach) holds a teammate's own files.
    const target = link === '<elsewhere>' ? join(box.tmp, 'elsewhere') : join(box.mount, 'Apps', link);
    const before = readdirSync(target).sort();
    const { r, text, swapped } = await launchWithSwap(swap, link === '<elsewhere>' ? target : link);
    expect(lstatSync(swapped).isSymbolicLink()).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(message);
    // No file and no folder in the folder the link leads to.
    expect(readdirSync(swapped).sort()).toEqual(before);
    expect(readFileSync(join(box.repo, 'kortix.yaml'), 'utf8')).toBe(text);
  });
});
