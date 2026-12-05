/**
 * `kortix apps deploy` and the App source rule (Config Volume Plan P6.3).
 * With the project folder live (flag `config_volume` on AND the import made
 * the folder), `--manifest-app <slug>` with no path deploys the App's Drive
 * folder and records `source_ref: drive:<path>`, which the CLI computes from
 * kortix.yaml. A deploy of a path records no `drive:` ref, and no file on disk
 * (a `.kortix-stage` marker) changes where a deploy says it came from. The
 * checkout copy is refused without --force. The fixtures are the states the
 * API produces (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  api, archiveEntries, box, commitCheckout, deployCall, deployment, drivesCalls, flagOff, git, MANIFEST, OTHER, PROJECT, runCli, setUp, sharedFolderAtProject, tearDown, writeFile,
} from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

/** The `source_ref` the deploy sent, or null. */
const sentRef = () => ((deployCall()?.body ?? {}) as { source_ref?: string }).source_ref ?? null;

describe('Drive provenance: only `--manifest-app <slug>` with no path, with the project folder live', () => {
  test.each([
    ['live (flag on, imported)', 'drive:/Project/Apps/storefront', {}],
    ['flag off', null, { flag: false, imported: false }],
    ['flag on, no made_at (not imported)', null, { imported: false }],
  ] as const)('%s: kortix apps deploy --manifest-app storefront sends source_ref %p', async (_state, ref, state) => {
    // The session mounts a folder at /Project in every state: before the import it is a person's shared folder (sharedFolderAtProject).
    Object.assign(api, state);
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBe(ref);
  });
});

describe('no file on disk decides where a deploy came from', () => {
  // A `.kortix-stage` file the deploy found at or above its path used to set source_ref and skip the git check.
  const marker = (slug: string, drivePath: string) => JSON.stringify({ project_id: PROJECT, slug, drive_path: drivePath });

  test('flag off, a committed apps/<slug>/.kortix-stage, a live deployment HEAD does not contain: refused as without the marker', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'old');
    writeFile(join(box.repo, 'apps', 'storefront', '.kortix-stage'), marker('storefront', '/Project/Apps/storefront'));
    commitCheckout();
    git(box.repo, 'checkout', '-q', '-b', 'other');
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'newer');
    git(box.repo, 'commit', '-qam', 'newer');
    const newer = git(box.repo, 'rev-parse', 'HEAD');
    git(box.repo, 'checkout', '-q', 'main');
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 7, source_ref: 'other', source_commit: newer });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(`Live v7 (${newer})`);
    expect(r.stderr).toContain('is not contained in HEAD');
    expect(api.uploaded).toBeNull();
  });

  test('live: the stage folder of App storefront, deployed with --manifest-app crm, records no drive: ref', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), 'x');
    const build = (await runCli(['apps', 'stage', 'storefront'])).stdout.trim();
    const r = await runCli(['apps', 'deploy', build, '--manifest-app', 'crm', '--no-wait']);
    expect(r.code).toBe(0);
    expect(sentRef()).toBeNull();
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('live: stage does not copy a marker planted in the Drive source, and the deploy of the build records no drive: ref', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'dist', '.kortix-stage'), marker('x', '/Project/Memory'));
    writeFile(join(box.mount, 'Apps', 'storefront', 'dist', 'index.html'), 'x');
    const build = (await runCli(['apps', 'stage', 'storefront'])).stdout.trim();
    expect(existsSync(join(build, 'dist', 'index.html'))).toBe(true);
    expect(existsSync(join(build, 'dist', '.kortix-stage'))).toBe(false);
    // Planted in the build folder after the stage: still nothing.
    writeFileSync(join(build, 'dist', '.kortix-stage'), marker('storefront', '/Project/Memory'));
    const r = await runCli(['apps', 'deploy', join(build, 'dist'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(await archiveEntries()).not.toContain('.kortix-stage');
    expect(sentRef()).toBeNull();
  });
});

describe('kortix apps deploy', () => {
  test('live: the manifest path deploys the Drive folder, not the checkout copy, and records where it came from', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFile(join(box.repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('from-drive.html');
    expect(entries).not.toContain('from-checkout.html');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('flag on, not imported, a person’s folder shared at /Project is mounted: the checkout copy deploys, never that folder', async () => {
    Object.assign(api, { imported: false, drives: [sharedFolderAtProject()] });
    writeFile(join(box.mount, 'Apps', 'storefront', 'from-shared-folder.html'), 'a member’s file');
    writeFile(join(box.repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('from-checkout.html');
    expect(entries).not.toContain('from-shared-folder.html');
    expect(deployCall()?.body).not.toHaveProperty('source_ref');
    expect(drivesCalls()).toHaveLength(0);
  });

  test('live, /Project skipped, the checkout holds a copy: refuses before any upload', async () => {
    Object.assign(api, { drives: [], skipped: [{ driveId: 'drive-1', name: '/Project', reason: 'too_large' }] });
    writeFile(join(box.repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('too_large');
    expect(api.uploaded).toBeNull();
    expect(api.calls.some((c) => c.path.includes('/artifacts'))).toBe(false);
  });

  test('a deploy of the stage folder is a path deploy: no drive: ref, and no checkout commit (the stage folder is outside git)', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    commitCheckout();
    // TMPDIR inside the checkout, as /workspace is in a box.
    const build = (await runCli(['apps', 'stage', 'storefront'], { env: { TMPDIR: join(box.repo, 'tmp') } })).stdout.trim();
    const r = await runCli(['apps', 'deploy', build, '--slug', 'storefront', '--type', 'static', '--no-wait']);
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('index.html');
    expect(entries).not.toContain('.kortix-stage');
    expect(deployCall()?.body).not.toHaveProperty('source_ref');
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('live: a build deployed with --manifest-app takes the block, and records no drive: ref', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '    labels: [site]', ''].join('\n'));
    writeFile(join(box.tmp, 'scratch', 'dist', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(box.tmp, 'scratch', 'dist'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(api.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ labels: ['site'] });
    expect(sentRef()).toBeNull();
  });

  test('live: the Drive folder itself as the path is a path deploy too: the block applies, no drive: ref', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '    labels: [site]', ''].join('\n'));
    const r = await runCli(['apps', 'deploy', join(box.mount, 'Apps', 'storefront'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(api.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ labels: ['site'] });
    expect(sentRef()).toBeNull();
  });

  test('live: the checkout copy of the App is refused without --force, and deployed with it', async () => {
    writeFile(join(box.repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const refused = await runCli(['apps', 'deploy', 'apps/storefront', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain(join(box.mount, 'Apps', 'storefront'));
    expect(refused.stderr).toContain('--force');
    expect(api.uploaded).toBeNull();
    const forced = await runCli(['apps', 'deploy', 'apps/storefront', '--manifest-app', 'storefront', '--force', '--no-wait']);
    expect(forced.code).toBe(0);
    expect(await archiveEntries()).toContain('from-checkout.html');
  });

  test('live: an App whose path is config deploys from the checkout and records its commit', async () => {
    writeFileSync(join(box.repo, 'kortix.yaml'), `${MANIFEST}  linkcheck:\n    path: tools/linkcheck\n    type: static\n`);
    writeFile(join(box.repo, 'tools', 'linkcheck', 'index.html'), '<!doctype html>');
    const head = commitCheckout();
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'linkcheck', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(deployCall()?.body).toMatchObject({ source_commit: head, source_ref: 'main' });
  });

  test('a path outside every block that exists nowhere fails plainly, with no folder read', async () => {
    writeFile(join(box.mount, 'Apps', 'nope', 'index.html'), 'x');
    const r = await runCli(['apps', 'deploy', 'apps/nope', '--slug', 'nope', '--type', 'static', '--no-wait']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('does not exist');
    expect(drivesCalls()).toHaveLength(0);
  });

  test('kill switch (flag off after the import), a live deployment from the Drive: a git deploy is refused, and the step it names is --force', async () => {
    Object.assign(api, { flag: false, drives: [] });
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 4, source_ref: 'drive:/Project/Apps/storefront' });
    const refused = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('drive:/Project/Apps/storefront');
    expect(refused.stderr).toContain('--force');
    expect(refused.stderr).not.toContain('kortix apps stage');
    expect(api.uploaded).toBeNull();
    const forced = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--force', '--no-wait']);
    expect(forced.code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_force: true });
  });

  test('live: a Drive deploy over a live git commit that the import commit does not contain is refused without --force', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    const imported = commitCheckout();
    writeFile(join(box.repo, 'apps', 'storefront', 'later.html'), 'deployed from a branch after the import');
    git(box.repo, 'add', '-A');
    git(box.repo, 'commit', '-q', '-m', 'after the import');
    const later = git(box.repo, 'rev-parse', 'HEAD');
    api.importSha = imported;
    const live = (sourceCommit: string) => deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: sourceCommit });
    api.liveDeployment = live(later);
    const refused = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain(later);
    expect(refused.stderr).toContain('--force');
    expect(api.uploaded).toBeNull();
    expect((await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--force', '--no-wait'])).code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront', source_force: true });
    // The import commit contains the live commit: the deploy goes.
    api.liveDeployment = live(imported);
    api.calls = [];
    expect((await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait'])).code).toBe(0);
  });

  test('live: git cannot answer whether the import commit contains the live commit: a warning that names the live version and the Drive folder it deploys', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    api.importSha = commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', version: 3, source_ref: 'main', source_commit: 'f'.repeat(40) });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`could not check that live v3 (git commit ${'f'.repeat(40)})`);
    expect(r.stderr).toContain('deploying /Project/Apps/storefront over it');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront', source_force: false });
  });

  test('flag off, a live deployment from a git branch: the checkout deploy goes as before', async () => {
    flagOff();
    writeFile(join(box.repo, 'apps', 'storefront', 'index.html'), 'x');
    const head = commitCheckout();
    api.liveDeployment = deployment({ deployment_id: 'dep-live', source_ref: 'main', source_commit: head });
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_ref: 'main', source_commit: head });
    expect(drivesCalls()).toHaveLength(0);
  });

  test('flag off, a person’s folder shared at /Project is mounted: the checkout deploys and the drives route is not read', async () => {
    flagOff();
    api.drives = [sharedFolderAtProject()];
    writeFile(join(box.repo, 'apps', 'storefront', 'from-checkout.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('from-checkout.html');
    expect(drivesCalls()).toHaveLength(0);
  });

  test('an --image deploy reads no folders: it works when the drives route answers 404', async () => {
    api.drivesStatus = 404;
    const r = await runCli(['apps', 'deploy', '--image', 'nginx:1.27-alpine', '--slug', 'nginx', '--command', '["nginx"]', '--port', '80', '--no-wait']);
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('a deploy to another workspace than the box’s own reads no folders', async () => {
    api.drivesStatus = 404;
    writeFile(join(box.tmp, 'site', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(box.tmp, 'site'), '--slug', 'storefront', '--type', 'static', '--no-wait'], { project: OTHER });
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });

  test('an explicit path outside every manifest block reads no folders', async () => {
    api.drivesStatus = 404;
    writeFile(join(box.tmp, 'site', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(box.tmp, 'site'), '--slug', 'storefront', '--type', 'static', '--no-wait']);
    expect(r.code).toBe(0);
    expect(drivesCalls()).toHaveLength(0);
  });
});
