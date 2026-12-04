/**
 * Integration test (real Postgres, local bare git repositories as the
 * remotes, Platinum faked at `fetch`): how the git export of config volumes
 * (Config Volume Plan P7.1) counts failures.
 *
 * - 24 h of failures turn it `failed`; only a new version retries it.
 * - A failure after skips counts from 1: skips carried in `attempts` are not
 *   failures.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { configGitExports } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { runConfigGitExportTick } = await import('../projects/config-git-export/export');
const { THREE, at, fake, install, log, remove, setHead, statusOf, v, workspace } = await import('./helpers/config-git-export');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-git-export-failures');
  install();
});
afterAll(remove);

describe('the config git export failure count', () => {
  test('24 hours of failures turn the export failed; only a new version retries it', async () => {
    const w = await workspace(THREE);
    const hook = join(w.bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    // 28 failures in a row: 1+2+4+8+16+32 minutes, then 22 × 60 minutes = 1,383 minutes of failing.
    await db.insert(configGitExports).values({ projectId: w.projectId, status: 'retrying', attempts: 28, nextAttemptAt: at(0), lastErrorCode: 'push_rejected' });

    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 29, nextAttemptAt: at(60).toISOString() });
    await runConfigGitExportTick(at(60));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 30, nextAttemptAt: null, failedHeadVersionId: v(3) });

    rmSync(hook);
    await runConfigGitExportTick(at(600));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'failed', attempts: 30 });

    const v4 = fake.land(w.volumeId, { 'prompts/hello.md': 'Hello.\n' });
    await setHead(w.projectId, v4);
    await runConfigGitExportTick(at(601));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'ok', attempts: 0, lastVersionId: v4, failedHeadVersionId: null });
    expect(log(w.bare, 'main', 1)[0]!.body).toContain(`Kortix-Config-Version: ${v4}`);
  });

  test('a failure after skips counts one failure: the skips carried in attempts never make it fail early', async () => {
    const w = await workspace(THREE);
    // Seven skips in a row (flag off), then the flag came back on.
    await db.insert(configGitExports).values({ projectId: w.projectId, status: 'skipped', attempts: 7, lastErrorCode: 'flag_off', nextAttemptAt: at(0) });
    const hook = join(w.bare, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    await runConfigGitExportTick(at(0));
    expect(await statusOf(w.projectId)).toMatchObject({ status: 'retrying', attempts: 1, lastErrorCode: 'push_rejected', nextAttemptAt: at(1).toISOString() });
    rmSync(hook);
  });
});
