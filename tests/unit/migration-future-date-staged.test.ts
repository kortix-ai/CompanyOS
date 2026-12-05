import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// 2026-12-05 #13788 merged a migration stamped 55 min ahead of UTC. pre-commit
// runs `check-migration-order.sh --staged`: it refuses a staged NEW migration
// more than 5 min ahead of UTC. A fake clock (MIGRATION_ORDER_NOW) replaces the
// real one; nothing sleeps.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';
const NOW = String(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000); // 2026-12-05 14:00:00 UTC

function repo(onDev: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'migration-future-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  const write = (name: string) => {
    mkdirSync(join(dir, DIR), { recursive: true });
    writeFileSync(join(dir, DIR, name), 'select 1;\n');
  };
  git('init', '-q', '-b', 'dev');
  for (const name of ['20261001000000000_old_on_dev.sql', ...onDev]) write(name);
  git('add', '-A');
  git('commit', '-q', '-m', 'dev');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const stage = (name: string) => {
    write(name);
    git('add', `${DIR}/${name}`);
  };
  const check = () =>
    spawnSync('sh', [SCRIPT, '--staged'], { cwd: dir, encoding: 'utf8', env: { ...process.env, MIGRATION_ORDER_NOW: NOW } });
  return { stage, check };
}

describe('staged migration future-date check', () => {
  it('refuses a new migration 6 minutes ahead and names file, stamp, UTC now and the fix', () => {
    const { stage, check } = repo();
    stage('20261205140600000_six_ahead.sql');
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261205140600000_six_ahead.sql (0 h 6 min ahead)`);
    expect(r.stderr).toContain('now 2026-12-05T14:00:00Z');
    expect(r.stderr).toContain('date -u +%Y%m%d%H%M%S000');
  });

  it('refuses a stamp 55 minutes ahead', () => {
    const { stage, check } = repo();
    stage('20261205145500000_local_time.sql');
    expect(check().stderr).toContain('0 h 55 min ahead');
  });

  it('allows a new migration 4 minutes ahead', () => {
    const { stage, check } = repo();
    stage('20261205140400000_four_ahead.sql');
    expect(check().status).toBe(0);
  });

  it('allows a new migration in the past', () => {
    const { stage, check } = repo();
    stage('20261205130000000_past.sql');
    expect(check().status).toBe(0);
  });

  it('allows a future-dated migration that origin/dev already has', () => {
    const { stage, check } = repo(['20261205150000000_future_on_dev.sql']);
    stage('20261205150000000_future_on_dev.sql');
    expect(check().status).toBe(0);
  });

  it('does not apply the order rule at commit time', () => {
    // A stamp before dev's newest passes here; pre-push refuses it later.
    const { stage, check } = repo(['20261205100000000_newest_on_dev.sql']);
    stage('20261205090000000_before_newest.sql');
    expect(check().status).toBe(0);
  });
});
