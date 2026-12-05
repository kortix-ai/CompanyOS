import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// On 2026-10-07 a migration older than dev's newest merged, and every Deploy Dev
// stopped at migrate (checkOrder). pre-push runs scripts/check-migration-order.sh,
// which refuses a branch whose new migration sorts at or before origin/dev's newest.
// The untrusted-name cases are in migration-order-names.test.ts and the CI job's
// --merged mode in migration-order-ci.test.ts: each file stays under ~10 s.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';

function repo(devRef = 'refs/remotes/origin/dev') {
  const dir = mkdtempSync(join(tmpdir(), 'migration-order-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  const add = (name: string) => {
    mkdirSync(dirname(join(dir, DIR, name)), { recursive: true });
    writeFileSync(join(dir, DIR, name), 'select 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  git('init', '-q', '-b', 'dev');
  add('20261007073001000_newest_on_dev.sql');
  if (devRef) git('update-ref', devRef, 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const push = (sha: string, ref = 'refs/heads/feature', now?: string, shell = 'sh') =>
    spawnSync(shell, [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      input: `${ref} ${sha} ${ref} ${'0'.repeat(40)}\n`,
      env: now ? { ...process.env, MIGRATION_ORDER_NOW: now } : process.env,
    });
  // A staging branch with a release commit of its own; returns its tip.
  const staging = () => {
    const at = git('branch', '--show-current').stdout.trim();
    git('switch', '-q', '-c', 'staging', 'feature');
    writeFileSync(join(dir, 'release.txt'), 'release\n');
    git('add', 'release.txt');
    git('commit', '-q', '-m', 'staging release');
    const tip = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', at);
    return tip;
  };
  return { add, push, git, dir, staging };
}

// 2026-12-04 #13708 merged migrations stamped in local time (UTC+05:30), ~5 h
// ahead of the merge. The guard refuses a new migration >5 min ahead of UTC.
const NOW = String(Date.UTC(2026, 11, 4, 14, 0, 0) / 1000);

describe('migration-order guard', () => {
  it('allows a new migration that sorts after origin/dev', () => {
    const { add, push } = repo();
    expect(push(add('20261007134337000_new.sql')).status).toBe(0);
  });

  it('refuses a new migration that sorts before origin/dev', () => {
    const { add, push } = repo();
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('refuses an older concurrent migration too', () => {
    const { add, push } = repo();
    expect(push(add('20261006182246238_idx.concurrent.ts')).status).toBe(1);
  });

  it('reads upstream/dev in a fork checkout whose origin has no dev', () => {
    const { add, push } = repo('refs/remotes/upstream/dev');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('compares against the newer of a stale origin/dev and upstream/dev', () => {
    const { add, push, git } = repo();
    const fork = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/upstream/dev', add('20261007140000000_newer_on_upstream.sql'));
    git('update-ref', 'refs/remotes/origin/dev', fork);
    git('switch', '-q', 'feature');
    git('merge', '-q', 'dev');
    expect(push(add('20261007100000000_between.sql')).status).toBe(1);
  });

  it('warns and allows the push when no dev ref exists', () => {
    const { add, push } = repo('');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('check skipped');
  });

  it('allows a stage-fix branch that carries a migration origin/dev already has', () => {
    // A release fix lands on dev first, then is cherry-picked onto staging.
    // staging has its own commit, so the stage-fix commit differs from dev's
    // and the guard must look the file up on origin/dev.
    const { add, push, git, staging } = repo();
    git('switch', '-q', 'dev');
    const fix = add('20261007140000000_fix.sql');
    git('update-ref', 'refs/remotes/origin/dev', fix);
    git('switch', '-q', '-c', 'stage-fix', staging());
    const picked = add('20261007140000000_fix.sql');
    expect(picked).not.toBe(fix);
    expect(push(picked, 'refs/heads/stage-fix/x').status).toBe(0);
    expect(push(add('20261007100000000_not_on_dev.sql'), 'refs/heads/stage-fix/x').status).toBe(1);
  });

  it('allows a branch with no new migration', () => {
    expect(repo().push('HEAD').status).toBe(0);
  });

  it('--head checks a commit at merge time, after dev got a newer migration than the last push saw', () => {
    // The gap the pre-push hook cannot see: the branch pushed while it sorted
    // last, then dev moved, then `gh pr merge` ran no hook.
    const { add, push, git } = repo();
    const head = add('20261007100000000_branch.sql');
    expect(push(head).status).toBe(0);
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/origin/dev', add('20261007140000000_newer_on_dev.sql'));
    const check = (rev: string) =>
      spawnSync('sh', [SCRIPT, '--head', rev], {
        cwd: git('rev-parse', '--show-toplevel').stdout.trim(),
        encoding: 'utf8',
        env: { ...process.env, MIGRATION_ORDER_NO_FETCH: '1' },
      });
    const r = check(head);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261007100000000_branch.sql`);
    expect(check('dev').status).toBe(0);
  });

  it('--head and --pr need a value', () => {
    const { git } = repo();
    const dir = git('rev-parse', '--show-toplevel').stdout.trim();
    for (const flag of ['--head', '--pr']) {
      expect(spawnSync('sh', [SCRIPT, flag], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
    }
  });

  describe('timestamp ahead of UTC', () => {
    it('refuses a new migration dated 6 minutes ahead and names how far, in UTC', () => {
      const { add, push } = repo();
      const r = push(add('20261204140600000_ahead.sql'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${DIR}/20261204140600000_ahead.sql (2026-12-04T14:06:00Z, 0 h 6 min ahead)`);
      expect(r.stderr).toContain('now 2026-12-04T14:00:00Z');
      expect(r.stderr).toContain('date -u +%Y%m%d%H%M%S000');
    });

    it('checks the clock on a push with no dev ref, and skips only the order check', () => {
      const { add, push } = repo('');
      const r = push(add('20261204145500000_no_ref.sql'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('order check skipped');
      expect(r.stderr).toContain(`${DIR}/20261204145500000_no_ref.sql (2026-12-04T14:55:00Z, 0 h 55 min ahead)`);
    });

    it('allows a new migration dated 4 minutes ahead', () => {
      const { add, push } = repo();
      expect(push(add('20261204140400000_ok.sql'), undefined, NOW).status).toBe(0);
    });

    it('refuses a migration stamped in local time, 5 h 30 min ahead', () => {
      const { add, push } = repo();
      const r = push(add('20261204193000000_local_time.concurrent.ts'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('5 h 30 min ahead');
    });

    it('does not refuse a migration that origin/dev already has', () => {
      // dev holds a future-dated file (the 2026-12-04 state); a branch that
      // cherry-picks it adds nothing new. Its own staging commit makes the
      // picked commit differ from dev's.
      const { add, push, git, staging } = repo();
      git('switch', '-q', 'dev');
      const future = add('20261204190000000_future_on_dev.sql');
      git('update-ref', 'refs/remotes/origin/dev', future);
      git('switch', '-q', '-c', 'stage-fix', staging());
      const picked = add('20261204190000000_future_on_dev.sql');
      expect(picked).not.toBe(future);
      expect(push(picked, 'refs/heads/stage-fix/x', NOW).status).toBe(0);
    });

    // Pinned clocks. Each case pins one branch of the date arithmetic: January and
    // February (the `m <= 2` year shift), a leap day, the month offset, the
    // seconds term, and the exact slack boundary.
    const at = (iso: string) => String(Date.parse(iso) / 1000);
    const cases: [string, string, string, number][] = [
      ['leap day, +299 s', '2028-02-29T12:00:00Z', '20280229120459000', 0],
      ['leap day, +301 s', '2028-02-29T12:00:00Z', '20280229120501000', 1],
      ['January, +301 s', '2027-01-01T00:00:00Z', '20270101000501000', 1],
      ['January, +299 s', '2027-01-01T00:00:00Z', '20270101000459000', 0],
      ['February, +1 day', '2027-02-14T12:00:00Z', '20270215120000000', 1],
      ['March after a leap day, +300 s', '2028-03-01T00:00:00Z', '20280301000500000', 0],
      ['exactly +300 s', '2026-12-04T14:00:00Z', '20261204140500000', 0],
      ['exactly +301 s', '2026-12-04T14:00:00Z', '20261204140501000', 1],
      ['seconds in NOW and stamp, +300 s', '2026-12-04T14:00:59Z', '20261204140559000', 0],
      ['+301 s with seconds in the stamp', '2026-12-04T14:00:59Z', '20261204140600000', 1],
    ];
    for (const [name, nowIso, stamp, status] of cases) {
      it(`pinned clock: ${name}`, () => {
        const { add, push } = repo();
        expect(push(add(`${stamp}_pinned.sql`), undefined, at(nowIso)).status).toBe(status);
      });
    }

    it('rounds the minutes up: +301 s prints 6 min, never 5 min', () => {
      const { add, push } = repo();
      const r = push(add('20261204140501000_round.sql'), undefined, NOW);
      expect(r.stderr).toContain('0 h 6 min ahead');
      expect(r.stderr).not.toContain('5 min ahead');
    });

    it('names dev\'s future newest and says to wait for it, never to date after it', () => {
      // The 2026-12-04 state: dev holds a 19:00 UTC stamp at 14:00 UTC. A fresh
      // date -u stamp sorts before it, and a stamp after it is in the future too.
      const { add, push, git } = repo();
      const base = git('rev-parse', 'HEAD').stdout.trim();
      git('switch', '-q', 'dev');
      git('update-ref', 'refs/remotes/origin/dev', add('20261204190000000_future_on_dev.sql'));
      git('switch', '-q', '-c', 'next', base);
      const r = push(add('20261204140000000_fresh_date_u.sql'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`sort at or before dev's newest migration, ${DIR}/20261204190000000_future_on_dev.sql`);
      expect(r.stderr).toContain(
        `dev's newest migration is dated ahead of UTC: ${DIR}/20261204190000000_future_on_dev.sql (2026-12-04T19:00:00Z, 5 h 0 min ahead)`,
      );
      expect(r.stderr).toContain('Do not date a migration after it');
      expect(r.stderr).toContain('Wait until 2026-12-04T19:00:00Z, then re-date each from date -u +%Y%m%d%H%M%S000');
      expect(r.stderr).not.toContain('Rename each to a fresh timestamp');
    });

    it('keeps the rename advice while dev\'s newest is not ahead of UTC', () => {
      const { add, push } = repo();
      const r = push(add('20261006182246238_old.sql'), undefined, NOW);
      expect(r.stderr).toContain('Rename each to a fresh timestamp');
      expect(r.stderr).not.toContain('Wait until');
    });

    it('refuses with "could not compute" when awk fails, never a wrong "0 h 0 min ahead"', () => {
      const { add, push } = repo();
      const sha = add('20261204141100000_awk_down.sql');
      const bin = mkdtempSync(join(tmpdir(), 'migration-order-bin-'));
      writeFileSync(join(bin, 'awk'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
      const saved = process.env.PATH;
      process.env.PATH = `${bin}:${saved}`;
      try {
        const r = push(sha, undefined, NOW);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('could not compute');
        expect(r.stderr).toContain(`${DIR}/20261204141100000_awk_down.sql`);
        expect(r.stderr).not.toContain('0 h 0 min');
      } finally {
        process.env.PATH = saved;
      }
    });

    it('reads the real clock when MIGRATION_ORDER_NOW is unset', () => {
      const { add, push } = repo();
      expect(push(add('20991231235959000_far_future.sql')).status).toBe(1);
    });
  });
});
