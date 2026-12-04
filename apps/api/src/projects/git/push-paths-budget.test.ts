/**
 * The budgets of `pushedChangedPathsByRef`, the path list the git proxy reads
 * to refuse a config change on a workspace served from its config volume.
 *
 * The mirror and git are stood in for and the clock is fake, so a 15 s budget
 * passes in no time: the real git path is covered by
 * push-manifest-check.test.ts and the integration push-refusal suite. Each
 * test proves the two outcomes the gate needs from a check that cannot decide:
 * the answer is null and no further work starts. The gate maps null to
 * `unreadable` (git-proxy/index.ts; the wire is covered by
 * receive-pack-gate.test.ts): a push that moves the default branch is refused,
 * any other push is forwarded.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const sha = (c: string) => c.repeat(40);
const MAIN_TIP = sha('d');
/** What a mirror whose fetch failed still holds for main. */
const STALE_MAIN_TIP = sha('e');

/** Every git child the check starts, by its arguments. */
let spawned: string[][] = [];
/** Every mirror fetch the check starts, by name. */
let mirrorFetches: string[] = [];
/** The object ids each `ensureStoreObjects` call fetched. */
let storeFetches: string[][] = [];
/** Runs after a git child answered: a test moves the clock here. */
let afterAnswer: (args: string[]) => void = () => {};
let refreshMirror: () => Promise<string> = async () => '/mirror';
let provenTip: string | null = MAIN_TIP;
/** The quarantine path of the last check, to wait for its removal. */
let quarantinePath = '';

function fakeSpawn(_cmd: string, args: string[], opts: { signal?: AbortSignal } = {}) {
  spawned.push(args);
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: unknown };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { on() {}, end() {} };
  if (args[0] === 'init') {
    quarantinePath = args.at(-1)!;
    mkdirSync(join(quarantinePath, 'objects', 'info'), { recursive: true });
  }
  let closed = false;
  const close = (code: number | null) => {
    if (closed) return;
    closed = true;
    child.emit('close', code);
  };
  // A killed child (SIGKILL) closes with no exit code.
  opts.signal?.addEventListener('abort', () => close(null));
  queueMicrotask(() => {
    if (opts.signal?.aborted) return close(null);
    if (args[0] === 'diff-tree') child.stdout.emit('data', Buffer.from('kortix.yaml\0'));
    close(0);
    afterAnswer(args);
  });
  return child;
}

const realChildProcess = await import('node:child_process');
mock.module('node:child_process', () => ({ ...realChildProcess, spawn: fakeSpawn }));
mock.module('./mirror', () => ({
  refreshMirror: () => refreshMirror(),
  provenMirrorTip: async () => provenTip,
  ensureStoreObjects: async (_repo: string, ids: string[]) => {
    mirrorFetches.push('ensureStoreObjects');
    storeFetches.push(ids);
  },
  ensureCommitTrees: async () => { mirrorFetches.push('ensureCommitTrees'); },
  lsTreeBlobs: () => [],
}));
const realReadCache = await import('./read-cache');
mock.module('./read-cache', () => ({ ...realReadCache, resolveRefSha: async () => STALE_MAIN_TIP }));

const { pushedChangedPathsByRef } = await import('./push-manifest-check');
const { servedConfigPushDenials } = await import('../../git-proxy/ref-policy');

const project = { projectId: 'p-budget', defaultBranch: 'main', manifestPath: 'kortix.yaml' } as never;
const MOVES_MAIN = [
  { ref: 'refs/heads/main', oldSha: sha('1'), newSha: sha('2') },
  { ref: 'refs/heads/feature', oldSha: sha('3'), newSha: sha('4') },
];
const LEAVES_MAIN = [
  { ref: 'refs/heads/feature', oldSha: sha('3'), newSha: sha('4') },
  { ref: 'refs/heads/other', oldSha: sha('5'), newSha: sha('6') },
];

/** A pack of `entries` (type 3 = blob, 7 = REF_DELTA on `base`), each declaring its real size. */
function packOf(entries: Array<{ type: number; data: Buffer; base?: string }>): Uint8Array {
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const parts = [head];
  for (const { type, data, base } of entries) {
    const bytes = [(type << 4) | (data.length & 0x0f)];
    for (let rest = Math.floor(data.length / 16); rest > 0; rest = Math.floor(rest / 128)) {
      bytes[bytes.length - 1]! |= 0x80;
      bytes.push(rest & 0x7f);
    }
    parts.push(Buffer.from(bytes));
    if (base) parts.push(Buffer.from(base, 'hex'));
    parts.push(deflateSync(data, { level: 9 }));
  }
  parts.push(Buffer.alloc(20));
  return new Uint8Array(Buffer.concat(parts));
}
const DELTA_BASE = sha('b');
const THIN_PACK = packOf([{ type: 3, data: Buffer.from('a new file\n') }, { type: 7, data: Buffer.from('a delta'), base: DELTA_BASE }]);
/** 16 MiB of zeros in a few KiB, then a REF_DELTA the walk must not reach. */
const BOMB_PACK = packOf([{ type: 3, data: Buffer.alloc(16 * 1024 * 1024) }, { type: 7, data: Buffer.from('a delta'), base: DELTA_BASE }]);

/** What the gate does with the answer null (git-proxy/index.ts `servedConfigPushRefusals`). */
function gateOnNull(updates: typeof MOVES_MAIN) {
  return servedConfigPushDenials(updates, { kind: 'unreadable' }, { defaultBranch: 'main' });
}

/** Wait until the check removed its quarantine: every child it starts has started. */
async function checkSettled() {
  for (let turn = 0; turn < 1000 && quarantinePath && existsSync(quarantinePath); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(quarantinePath && existsSync(quarantinePath)).toBeFalsy();
}

beforeEach(() => {
  jest.useFakeTimers();
  spawned = [];
  mirrorFetches = [];
  storeFetches = [];
  afterAnswer = () => {};
  refreshMirror = async () => '/mirror';
  provenTip = MAIN_TIP;
  quarantinePath = '';
});

afterEach(() => {
  jest.useRealTimers();
});

describe('pushedChangedPathsByRef budgets', () => {
  test('the check budget passes mid-loop: null, no further git child or mirror fetch, main-moving push refused, other forwarded', async () => {
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      mirrorFetches = [];
      // The first ref's paths are listed, then the 15 s budget passes.
      let moved = false;
      afterAnswer = (args) => {
        if (args[0] !== 'diff-tree' || moved) return;
        moved = true;
        jest.advanceTimersByTime(15_000);
      };
      const answer = await pushedChangedPathsByRef(project, updates, null);
      await checkSettled();
      expect(answer).toBeNull();
      // init and the first ref's diff-tree; nothing after the budget passed.
      expect(spawned.map((args) => args[0])).toEqual(['init', 'diff-tree']);
      expect(spawned[1]!.slice(-2)).toEqual([updates[0]!.oldSha, updates[0]!.newSha]);
      // The fetches of the old tips and new trees ran before the budget, none after.
      expect(mirrorFetches).toEqual(['ensureStoreObjects', 'ensureCommitTrees', 'ensureCommitTrees']);
    }
    expect(gateOnNull(MOVES_MAIN).map((d) => d.ref)).toEqual(['refs/heads/main', 'refs/heads/feature']);
    expect(gateOnNull(MOVES_MAIN)[0]!.reason).toContain('could not check this push of main');
    expect(gateOnNull(LEAVES_MAIN)).toEqual([]);
  });

  test('the check budget passes before the mirror fetches: none starts, and no git child after init', async () => {
    afterAnswer = (args) => {
      if (args[0] === 'init') jest.advanceTimersByTime(15_000);
    };
    const answer = await pushedChangedPathsByRef(project, MOVES_MAIN, null);
    await checkSettled();
    expect(answer).toBeNull();
    expect(spawned.map((args) => args[0])).toEqual(['init']);
    expect(mirrorFetches).toEqual([]);
  });

  test('a normal thin pack: its REF_DELTA base is pre-fetched into the mirror before index-pack', async () => {
    const answer = await pushedChangedPathsByRef(project, LEAVES_MAIN, THIN_PACK);
    await checkSettled();
    expect(answer).not.toBeNull();
    expect(storeFetches).toContainEqual([DELTA_BASE]);
    expect(spawned.map((args) => args[0]).slice(0, 2)).toEqual(['init', 'index-pack']);
  });

  test('a zlib bomb pack: no base is pre-fetched, index-pack still runs in the child, and the gate decides by the paths it lists', async () => {
    expect(BOMB_PACK.length).toBeLessThan(32 * 1024);
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      storeFetches = [];
      const answer = await pushedChangedPathsByRef(project, updates, BOMB_PACK);
      await checkSettled();
      // Only the old tips are fetched by id; the walk named no base.
      expect(storeFetches).toEqual([updates.map((u) => u.oldSha)]);
      expect(spawned.map((args) => args[0]).slice(0, 2)).toEqual(['init', 'index-pack']);
      // The stand-in git lists kortix.yaml for every ref: the gate refuses it by the rule.
      expect(answer).toEqual(new Map(updates.map((u) => [u.ref, ['kortix.yaml']])));
    }
  });

  test('the default-branch fetch fails (the mirror is stale, the tip unproven): null with no git child, main-moving push refused, other forwarded', async () => {
    provenTip = null;
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      const answer = await pushedChangedPathsByRef(project, updates, null);
      await checkSettled();
      expect(answer).toBeNull();
      expect(spawned).toEqual([]);
      expect(mirrorFetches).toEqual([]);
    }
    expect(gateOnNull(MOVES_MAIN).length).toBe(2);
    expect(gateOnNull(LEAVES_MAIN)).toEqual([]);
  });

  test('the default-branch fetch misses its deadline: null with no git child, main-moving push refused, other forwarded', async () => {
    refreshMirror = () => new Promise<string>(() => {});
    for (const updates of [MOVES_MAIN, LEAVES_MAIN]) {
      spawned = [];
      const pending = pushedChangedPathsByRef(project, updates, null);
      jest.advanceTimersByTime(15_000);
      expect(await pending).toBeNull();
      expect(spawned).toEqual([]);
      expect(mirrorFetches).toEqual([]);
    }
    expect(gateOnNull(MOVES_MAIN).length).toBe(2);
    expect(gateOnNull(LEAVES_MAIN)).toEqual([]);
  }, 2_000);
});
