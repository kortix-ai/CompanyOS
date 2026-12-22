/**
 * How many worktree web servers of this machine may be awake at once.
 *
 * Five `next dev` that wake in the same seconds each reach ~4 GB: 18.7 GB and critical memory pressure on a 24 GB
 * Mac, measured 2026-12-23. The kernel still reports normal pressure when they start, so the limit is a count.
 * An awake server holds one slot file; a page that finds no free slot waits, and an awake server that went quiet
 * gives its slot to it.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';

const GB_PER_AWAKE_SERVER = 10;
/** `beat` runs every few seconds; the age catches a slot whose pid was reused after a crash. */
const STALE_MS = 60_000;

export interface WebTurns {
  /** Resolves with a slot held. After `patienceMs` it resolves without one: a late page is better than none. */
  take(cancelled: () => boolean): Promise<void>;
  beat(): void;
  release(): void;
  /** Another worktree's page waits for a slot. */
  wanted(): boolean;
}

/** `KORTIX_WORKTREE_WEB_MAX`: a whole number of servers. Default: one per 10 GB of memory. */
export function maxAwake(raw: string | undefined, memoryBytes = totalmem()): number {
  if (!raw) return Math.max(1, Math.floor(memoryBytes / 1024 ** 3 / GB_PER_AWAKE_SERVER));
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`KORTIX_WORKTREE_WEB_MAX=${raw}: expected a whole number from 1`);
  return Number(raw);
}

function live(file: string): boolean {
  try {
    if (Date.now() - statSync(file).mtimeMs > STALE_MS) return false;
    process.kill(Number(readFileSync(file, 'utf8')), 0);
    return true;
  } catch { return false; }
}

export function webTurns(opts: { dir: string; port: number; max: number; log: (line: string) => void; patienceMs?: number }): WebTurns {
  const { dir, port, max, log, patienceMs = 5 * 60_000 } = opts;
  const waiter = join(dir, `wait-${port}`);
  let slot: string | null = null;
  mkdirSync(dir, { recursive: true });

  const claim = (): boolean => {
    for (let i = 0; i < max; i++) {
      const file = join(dir, `awake-${i}`);
      if (!live(file)) rmSync(file, { force: true });
      try { writeFileSync(file, String(process.pid), { flag: 'wx' }); slot = file; return true; } catch { /* taken */ }
    }
    return false;
  };
  const touch = (file: string) => { try { utimesSync(file, new Date(), new Date()); } catch { /* removed under us */ } };

  return {
    async take(cancelled) {
      if (slot || claim()) return;
      log(`web: ${max} other web servers are awake; this page waits until one is quiet (KORTIX_WORKTREE_WEB_MAX)`);
      writeFileSync(waiter, String(process.pid));
      const giveUp = Date.now() + patienceMs;
      try {
        while (!cancelled() && !claim()) {
          if (Date.now() > giveUp) return log('web: no web server went quiet in time; starting anyway');
          touch(waiter);
          await Bun.sleep(250);
        }
      } finally { rmSync(waiter, { force: true }); }
    },
    beat() { if (slot) touch(slot); },
    release() { if (slot) rmSync(slot, { force: true }); slot = null; },
    wanted: () => readdirSync(dir).some((f) => f.startsWith('wait-') && f !== `wait-${port}` && live(join(dir, f))),
  };
}
