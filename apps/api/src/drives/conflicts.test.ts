// The conflict scan pass: a drive whose storage calls fail backs off — the
// same shape the search indexer already has — instead of failing again every
// 15 s pass. KRTX-4686: Platinum's volume API hung for hours and the scanner
// logged two warn lines per active drive per pass (710 lines), while the
// indexer, which backs off, logged 6x less for the same failing calls.
//
// The learnings (2026-09-28, KRTX-614 and KRTX-338) set the warn rule these
// tests hold: never one warning per retry attempt, and a warn marks the
// transition into the failing state — a success re-arms it.

import { expect, mock, test } from 'bun:test';

// ── the fake storage: kd-d1 hangs on every read, kd-d2 answers its head ────
const failVolumeNames = new Set(['kd-d1']);
const volumeCalls: string[] = [];
const listCalls: string[] = [];
const updates: string[] = [];
const inserts: Array<Record<string, unknown>> = [];
const commitCalls: string[] = [];

// ── a woken box's merge: index.html holds the seed again, the newer save is the copy ──
const P = '/Artifacts/deck/index.html';
const COPY = '/Artifacts/deck/index (conflict 2026-12-09 1011).html';
const SEED = '<section data-slide>seed</section>';
const SAVE = '<section data-slide>save</section><section data-slide>2</section>';
type F = { version: string; text: string; mtime: number };
const T = Date.UTC(2026, 11, 9, 10, 0, 0);
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = (ms: number) => {
  let t = '';
  for (let i = 0, n = ms; i < 10; i++, n = Math.floor(n / 32)) t = CROCKFORD[n % 32] + t;
  return `${t}${'0'.repeat(16)}`;
};
const seedF: F = { version: ulid(T), text: SEED, mtime: T - 5_000 };
const saveF: F = { version: ulid(T + 60_000), text: SAVE, mtime: T + 60_000 };
const mergedF: F = { version: ulid(T + 120_000), text: SEED, mtime: T - 5_000 };
const wake = {
  // newest first
  line: [
    { id: `vc_${ulid(T + 120_000)}`, kind: 'merge', files: new Map([[P, mergedF], [COPY, saveF]]) },
    { id: `vc_${ulid(T + 60_000)}`, kind: 'api', files: new Map([[P, saveF]]) },
    { id: `vc_${ulid(T)}`, kind: 'api', files: new Map([[P, seedF]]) },
  ],
  head: new Map([[P, mergedF], [COPY, saveF]]),
  writes: [] as Array<{ path: string; text: string; ifMatch?: string }>,
  removeAttempts: [] as string[],
  removeFailures: 0,
};

export class FakeDriveStorageError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'DriveStorageError';
  }
}

mock.module('./volumes', () => ({
  DriveStorageError: FakeDriveStorageError,
  getDriveVolume: async (volume: { name: string }) => {
    volumeCalls.push(volume.name);
    if (failVolumeNames.has(volume.name)) {
      await Bun.sleep(2);
      throw new FakeDriveStorageError(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    }
    return { id: volume.name, head_commit_id: 'h1', ...(volume.name.startsWith('kd-s') ? { type: 'sharedfs' } : {}) };
  },
  isKortixInternalPath: (path: string) => path.startsWith('/.kortix'),
  isMissingVolume: (err: unknown) => err instanceof FakeDriveStorageError && err.code === 'volume_not_found',
  listVolumeFiles: async (volume: { name: string }) => {
    listCalls.push(volume.name);
    if (!volume.name.startsWith('kd-w')) return [];
    return [...wake.head].map(([path, f]) => ({ path, type: 'file', size: f.text.length, mtime: f.mtime }));
  },
  // The wake history (drives/stale-conflict.ts), for the kd-w* drives.
  listVolumeCommits: async (volume: { name: string }) => {
    commitCalls.push(volume.name);
    if (volume.name === 'kd-w-down') throw new FakeDriveStorageError(503, 'Drive storage is unavailable', 'drive_storage_unavailable');
    return wake.line.map(({ id, kind }) => ({ id, kind }));
  },
  statVolumeFile: async (_v: unknown, path: string, at?: string) => {
    const f = (at ? wake.line.find((c) => c.id === at)!.files : wake.head).get(path);
    if (!f) throw new FakeDriveStorageError(404, 'File or folder not found', 'not_found');
    return { path, type: 'file', size: f.text.length, mtime: f.mtime, version: f.version };
  },
  readVolumeFile: async (_v: unknown, path: string, _range?: string, at?: string) =>
    new Response((at ? wake.line.find((c) => c.id === at)!.files : wake.head).get(path)!.text),
  writeVolumeFile: async (_v: unknown, path: string, body: Uint8Array, opts: { ifMatch?: string }) => {
    wake.writes.push({ path, text: new TextDecoder().decode(body), ifMatch: opts.ifMatch });
    return { path, size: body.byteLength };
  },
  removeVolumeFile: async (_v: unknown, path: string) => {
    wake.removeAttempts.push(path);
    if (wake.removeFailures > 0) {
      wake.removeFailures--;
      throw new FakeDriveStorageError(503, 'Drive storage is unavailable', 'drive_storage_unavailable');
    }
  },
}));

// ── two drives, both already scanned at head h1 ────────────────────────────
const driveRows = [
  { driveId: 'd1', platinumVolumeId: 'v1', platinumVolumeName: 'kd-d1', platinumVolumeRegion: null, conflictScanHead: 'h1' },
  { driveId: 'd2', platinumVolumeId: 'v2', platinumVolumeName: 'kd-d2', platinumVolumeRegion: null, conflictScanHead: 'h1' },
];
const mountList = [{ driveId: 'd1' }, { driveId: 'd2' }];

const tableRows = new Map<string, unknown[]>([
  ['drives', driveRows],
  ['sessionSandboxes', [{ metadata: {} }]],
  ['driveConflicts', []],
]);
// A chainable thenable: every builder method returns another chain, and an
// await resolves the table's rows (never a real query).
function chain(result: unknown[]): unknown {
  return new Proxy(() => {}, {
    get: (_t, prop) => {
      if (prop === 'then') return (res: (r: unknown[]) => void) => res(result);
      return () => chain(result);
    },
  });
}

// Every export the graph needs is a table stub carrying its name; the db stub
// below reads it.
const dbTables = ['accountTokens', 'accounts', 'driveConflicts', 'driveIndexEntries', 'drives', 'projectSessions', 'projects', 'sessionSandboxes'];
mock.module('@kortix/db', () => ({
  ...Object.fromEntries(dbTables.map((name) => [name, { __t: name }])),
  // drives/project-folder.ts imports it; never called here.
  readStoredAgentGrant: () => null,
}));
mock.module('../shared/db', () => ({
  db: {
    select: () => ({ from: (t: { __t?: string }) => chain(tableRows.get(t.__t ?? '') ?? []) }),
    update: (t: { __t?: string }) => {
      updates.push(t.__t ?? '');
      return chain([]);
    },
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserts.push(v);
        return chain([]);
      },
    }),
    delete: () => chain([]),
  },
}));
mock.module('./service', () => ({
  DRIVE_MOUNTS_METADATA_KEY: 'driveMounts',
  driveVolume: (d: { platinumVolumeName: string; platinumVolumeRegion: string | null }) => ({
    name: d.platinumVolumeName,
    region: d.platinumVolumeRegion ?? null,
  }),
  recordedDriveMounts: () => mountList,
  refreshDriveNotes: () => {},
  // Names other importers of the drive service link against; inert in this suite.
  enforceDriveMounts: async () => ({ sessions: 0, failed: 0 }),
  ensureProjectDrive: async () => null,
  findProjectDrive: async () => null,
  followAccessChange: async () => {},
  followPendingMountPass: async () => {},
  withinPromptFollowBudget: <T,>(run: () => Promise<T>) => run(),
  followRepositoryAccess: async () => {},
  listFolderGrants: async () => [],
  projectFolderGrantFor: async () => null,
  queueProjectFolderRecheck: async () => {},
  readDriveVolume: async (_drive: unknown, _op: unknown, empty: () => unknown) => empty(),
  recordBootedBox: async () => null,
  widenSessionReach: async (_scope: unknown, write: () => Promise<unknown>) => ({ value: await write() }),
  writeDriveVolume: async () => undefined,
}));

const warns: string[] = [];
mock.module('../lib/logger', () => ({
  logger: {
    warn: (message: string) => warns.push(message),
    info: () => {},
    error: () => {},
  },
}));

const { runConflictScan, scanDriveConflicts } = await import('./conflicts');
const { createDriveBackoff } = await import('./backoff');

test('a drive whose scan fails backs off: later passes skip it and do not warn again', async () => {
  await runConflictScan(); // pass 1: d1 times out, d2 succeeds
  await runConflictScan(); // pass 2
  await runConflictScan(); // pass 3
  expect(volumeCalls).toEqual(['kd-d1', 'kd-d2', 'kd-d2', 'kd-d2']);
  expect(warns.filter((m) => m.includes('conflict scan of d1'))).toHaveLength(1);
});

test('a failed drive waits 30 s doubling to the cap, and only until the wait elapses', () => {
  const b = createDriveBackoff(45_000);
  const down = new FakeDriveStorageError(503, 'Drive storage is unavailable', 'drive_storage_unavailable');
  expect(b.fail('d1', down)).toEqual({ waitMs: 30_000, firstFailure: true });
  expect(b.fail('d1', down)).toEqual({ waitMs: 45_000, firstFailure: false }); // 60 s capped at 45 s
  expect(b.waiting().has('d1')).toBe(true);
  expect(b.waiting(Date.now() + 46_000).has('d1')).toBe(false); // elapsed: skipped, not forgotten
  // A sustained outage: the attempt after the wait keeps doubling and stays quiet.
  expect(b.fail('d1', down)).toEqual({ waitMs: 45_000, firstFailure: false });
});

test('storage\'s Retry-After wins when it asks longer than the doubling', () => {
  const b = createDriveBackoff(30 * 60_000);
  expect(b.fail('d1', new FakeDriveStorageError(429, 'rate limited', 'rate_limited', 120)).waitMs).toBe(120_000);
});

test('a success re-arms the warn: the next failure is a first failure again', () => {
  const b = createDriveBackoff(30 * 60_000);
  b.fail('d1', new Error('down'));
  expect(b.fail('d1', new Error('down')).firstFailure).toBe(false);
  b.ok('d1');
  expect(b.fail('d1', new Error('down')).firstFailure).toBe(true);
});

test('a shared (live) drive is not scanned, and its open conflicts are closed: nothing merges on it any more', async () => {
  updates.length = 0;
  listCalls.length = 0;
  const shared = { driveId: 's1', platinumVolumeId: 'vs', platinumVolumeName: 'kd-s1', platinumVolumeRegion: null, conflictScanHead: 'h0' };
  expect(await scanDriveConflicts(shared as never)).toEqual([]);
  expect(listCalls).toEqual([]);
  expect(updates).toEqual(['driveConflicts']);
});

test('a block drive whose head moved is scanned as before, and closes nothing it still finds', async () => {
  updates.length = 0;
  listCalls.length = 0;
  const block = { driveId: 'b1', platinumVolumeId: 'vb', platinumVolumeName: 'kd-b1', platinumVolumeRegion: null, conflictScanHead: 'h0' };
  expect(await scanDriveConflicts(block as never)).toEqual([]);
  expect(listCalls).toEqual(['kd-b1']);
  // Only the scan head is recorded: no conflict was open, none is closed.
  expect(updates).toEqual(['drives']);
});

const wakeDrive = (name: string) => ({ driveId: name, platinumVolumeId: 'vw', platinumVolumeName: name, platinumVolumeRegion: null, conflictScanHead: 'h0' });
const resetWake = () => {
  inserts.length = 0;
  commitCalls.length = 0;
  wake.writes.length = 0;
  wake.removeAttempts.length = 0;
  wake.removeFailures = 0;
};

test('a merge that kept a woken box\'s old copy: the newer save is written back, the copy removed, the conflict recorded closed', async () => {
  resetWake();
  wake.removeFailures = 1; // the first remove fails: it is tried once more
  expect(await scanDriveConflicts(wakeDrive('kd-w1') as never)).toEqual([]);
  expect(wake.writes).toEqual([{ path: P, text: SAVE, ifMatch: mergedF.version }]);
  expect(wake.removeAttempts).toEqual([COPY, COPY]);
  expect(inserts).toHaveLength(1);
  expect(inserts[0]).toMatchObject({ driveId: 'kd-w1', path: COPY, originalPath: P });
  expect(inserts[0]!.resolvedAt).toBeInstanceOf(Date);
});

test('the same path is not restored twice within 10 minutes: the second merge stays a conflict copy', async () => {
  resetWake();
  expect(await scanDriveConflicts(wakeDrive('kd-w-loop') as never)).toEqual([]);
  expect(wake.writes).toHaveLength(1);
  resetWake();
  expect(await scanDriveConflicts(wakeDrive('kd-w-loop') as never)).toEqual([COPY]);
  expect(wake.writes).toEqual([]);
  expect(inserts[0]!.resolvedAt).toBeNull();
});

test('a check that fails keeps today\'s behaviour: the copy stays and the conflict is open', async () => {
  resetWake();
  expect(await scanDriveConflicts(wakeDrive('kd-w-down') as never)).toEqual([COPY]);
  expect(wake.writes).toEqual([]);
  expect(wake.removeAttempts).toEqual([]);
  expect(inserts[0]!.resolvedAt).toBeNull();
});

test('history is fetched once per scan, however many copies it checks', async () => {
  resetWake();
  const second = '/Artifacts/deck/index (conflict 2026-12-09 1012).html';
  wake.head.set(second, { ...seedF, text: '<p>older box text</p>' });
  try {
    await scanDriveConflicts(wakeDrive('kd-w-once') as never);
    expect(commitCalls).toEqual(['kd-w-once']);
  } finally {
    wake.head.delete(second);
  }
});
