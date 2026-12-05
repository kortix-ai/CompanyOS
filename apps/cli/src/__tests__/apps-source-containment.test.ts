/**
 * An App's `path` in kortix.yaml names one App's folder inside its root: the
 * checkout, or the project folder once it is live. Any member who commits
 * kortix.yaml writes the path, and a teammate's `kortix apps deploy` uploads
 * the folder it names. The CLI refuses what `kortix validate` refuses (an
 * absolute path, a `..` segment), the whole repository (`.`, or a block with
 * no path), and a folder that a link leads out of its root, in `source`,
 * `stage` and `deploy`, before it copies or uploads anything. The CLI runs as
 * a process (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, archiveEntries, box, commitCheckout, deployCall, flagOff, projectFolder, runCli, setUp, tearDown, writeFile } from './support/apps-source-harness.ts';

/** A folder outside the checkout and the project folder: a teammate's own files. */
const outside = () => join(box.tmp, 'outside');

beforeEach(() => {
  setUp();
  writeFile(join(outside(), 'secret.txt'), 'a teammate’s file');
});
afterEach(tearDown);

/** kortix.yaml with the Apps `name: path`, each a YAML double-quoted scalar. */
function manifest(apps: Record<string, string>) {
  const blocks = Object.entries(apps).flatMap(([name, path]) => [`  ${name}:`, `    path: ${JSON.stringify(path)}`, '    type: static']);
  writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', ...blocks, ''].join('\n'));
}

/** `source`, `stage` and `deploy` of `slug`: each refused with `message`, and nothing copied, deployed or uploaded. */
async function expectAllRefused(slug: string, message: string) {
  for (const args of [['apps', 'source', slug], ['apps', 'stage', slug], ['apps', 'deploy', '--manifest-app', slug, '--no-wait']]) {
    const r = await runCli(args);
    expect(r.code, args.join(' ')).not.toBe(0);
    expect(r.stdout, args.join(' ')).toBe('');
    expect(r.stderr, args.join(' ')).toContain(message);
  }
  expect(existsSync(join(box.home, '.cache'))).toBe(false);
  expect(deployCall()).toBeUndefined();
  expect(api.uploaded).toBeNull();
}

describe('an App path in kortix.yaml that leads out of its root', () => {
  test.each([
    ['a ".." segment', '../outside', 'must not contain ".." path segments'],
    ['an absolute path', '<outside>', 'must be a path relative to the repo root'],
  ])('%s is refused, with the project folder off and live', async (_, path, message) => {
    manifest({ evil: path === '<outside>' ? outside() : path });
    flagOff();
    await expectAllRefused('evil', message);
    Object.assign(api, { flag: true, imported: true, drives: [projectFolder()] });
    await expectAllRefused('evil', message);
  });

  test('flag off: a committed link apps/evil to a folder outside the checkout is refused; a link that stays inside is not', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    symlinkSync(outside(), join(box.repo, 'apps', 'evil'));
    symlinkSync('storefront', join(box.repo, 'apps', 'alias'));
    manifest({ evil: 'apps/evil', alias: 'apps/alias' });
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
    manifest({ evil: 'tools/evil' });
    await expectAllRefused('evil', 'leads out of the repository through a link');
  });
});

describe('an App that names no folder of its own', () => {
  const live = () => Object.assign(api, { flag: true, imported: true, drives: [projectFolder()] });

  test('`path: .` (the whole repository) is refused, with the project folder off and live', async () => {
    writeFile(join(box.repo, 'notes.txt'), 'a teammate’s working file');
    manifest({ web: '.' });
    flagOff();
    await expectAllRefused('web', 'is the whole repository');
    live();
    await expectAllRefused('web', 'is the whole repository');
  });

  test('a block with no path: a deploy that names no path refuses it, never uploads the repository root, with the project folder off and live', async () => {
    writeFile(join(box.repo, 'notes.txt'), 'a teammate’s working file');
    writeFileSync(join(box.repo, 'kortix.yaml'), 'apps:\n  web:\n    type: static\n');
    flagOff();
    for (const state of ['flag off', 'live']) {
      if (state === 'live') live();
      // The only block is the default, and --manifest-app names it.
      for (const args of [['apps', 'deploy', '--no-wait'], ['apps', 'deploy', '--manifest-app', 'web', '--no-wait']]) {
        const r = await runCli(args);
        expect(r.code, `${state}: ${args.join(' ')}`).not.toBe(0);
        expect(r.stderr, `${state}: ${args.join(' ')}`).toContain('apps.web in kortix.yaml names no path');
      }
    }
    expect(deployCall()).toBeUndefined();
    expect(api.uploaded).toBeNull();
  });
});
