/**
 * `kortix apps deploy` and the App source rule (Config Volume Plan P6.3).
 * With the project folder live (flag `config_volume` on AND the import made
 * the folder) a manifest App deploys from the Drive and records
 * `source_ref: drive:<path>`; a folder `stage` made records the same through
 * its marker; the checkout copy is refused without --force. The fixtures are
 * the states the API produces (support/apps-source-harness.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  api, archiveEntries, box, commitCheckout, deployCall, deployment, drivesCalls, flagOff, git, MANIFEST, OTHER, runCli, setUp, sharedFolderAtProject, tearDown, writeFile,
} from './support/apps-source-harness.ts';

beforeEach(setUp);
afterEach(tearDown);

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

  test('a deploy from the stage folder records drive:/Project/Apps/<slug> and never the checkout HEAD, with no --manifest-app', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'index.html'), '<!doctype html>');
    commitCheckout();
    // TMPDIR inside the checkout, as /workspace is in a box.
    const build = (await runCli(['apps', 'stage', 'storefront'], { env: { TMPDIR: join(box.repo, 'tmp') } })).stdout.trim();
    const r = await runCli(['apps', 'deploy', build, '--slug', 'storefront', '--type', 'static', '--no-wait']);
    expect(r.code).toBe(0);
    const entries = await archiveEntries();
    expect(entries).toContain('index.html');
    expect(entries).not.toContain('.kortix-stage');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
    // A stage folder that git ignores inside the checkout: its build output records the Drive, not the checkout HEAD.
    writeFileSync(join(box.repo, '.git', 'info', 'exclude'), '.kortix/\n');
    const ignored = join(box.repo, '.kortix', 'build', 'storefront');
    expect((await runCli(['apps', 'stage', 'storefront', '--to', ignored])).code).toBe(0);
    writeFile(join(ignored, 'dist', 'index.html'), 'built');
    api.calls = [];
    expect((await runCli(['apps', 'deploy', join(ignored, 'dist'), '--slug', 'storefront', '--type', 'static', '--no-wait'])).code).toBe(0);
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
    expect(deployCall()?.body).not.toHaveProperty('source_commit');
  });

  test('live: a build deployed with --manifest-app takes the block and records the Drive source', async () => {
    writeFile(join(box.tmp, 'scratch', 'dist', 'index.html'), '<!doctype html>');
    const r = await runCli(['apps', 'deploy', join(box.tmp, 'scratch', 'dist'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(await archiveEntries()).toContain('index.html');
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
  });

  test('live: the Drive folder as the path, with --manifest-app, takes the block', async () => {
    writeFile(join(box.mount, 'Apps', 'storefront', 'from-drive.html'), '<!doctype html>');
    writeFileSync(join(box.repo, 'kortix.yaml'), ['apps:', '  storefront:', '    path: apps/storefront', '    type: static', '    labels: [site]', ''].join('\n'));
    const r = await runCli(['apps', 'deploy', join(box.mount, 'Apps', 'storefront'), '--manifest-app', 'storefront', '--no-wait']);
    expect(r.code).toBe(0);
    expect(api.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ labels: ['site'] });
    expect(deployCall()?.body).toMatchObject({ source_ref: 'drive:/Project/Apps/storefront' });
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

  test('live: a Drive deploy over a live git commit that the import commit does not contain is refused without --force; git that cannot answer warns', async () => {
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
    // A live commit git does not know: a warning, and the deploy goes.
    api.liveDeployment = live('f'.repeat(40));
    api.calls = [];
    const unknown = await runCli(['apps', 'deploy', '--manifest-app', 'storefront', '--no-wait']);
    expect(unknown.code).toBe(0);
    expect(unknown.stderr).toContain('could not check');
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
