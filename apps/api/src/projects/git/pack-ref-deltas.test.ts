// The walk of a pushed pack's REF_DELTA bases, on packs built byte by byte.
// It runs in the API process on client bytes, so every inflate it makes is
// recorded: none may read or write past its bounds. The clock is fake: a walk
// only runs out of time when a test moves the clock.
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { deflateSync } from 'node:zlib';

type Inflate = { maxOutputLength: number | undefined; input: number; written: number | null };
/** The bound, input size and output size of every inflate the walk made. */
let inflates: Inflate[] = [];
/** Runs after each inflate, with the number made so far: a test moves the clock here. */
let afterInflate: (made: number) => void = () => {};
const realZlib = await import('node:zlib');
// Kept before the mock: the mock replaces the export on the module itself.
const realInflateSync = realZlib.inflateSync;
mock.module('node:zlib', () => ({
  ...realZlib,
  inflateSync: (data: Buffer, opts: { maxOutputLength?: number; info?: boolean }) => {
    const call: Inflate = { maxOutputLength: opts?.maxOutputLength, input: data.length, written: null };
    inflates.push(call);
    try {
      const result = realInflateSync(data, opts as never) as unknown as { buffer?: Uint8Array; length?: number };
      call.written = result.buffer ? result.buffer.length : (result.length ?? null);
      return result;
    } finally {
      afterInflate(inflates.length);
    }
  },
}));
const { MAX_WALK_ENTRY_BYTES, MAX_WALK_TOTAL_BYTES, refDeltaBases } = await import('./pack-ref-deltas');

const MiB = 1024 * 1024;
const BLOB = 3;
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** The walk's limits, stated here as numbers: entries per pack, time, compressed bytes one inflate reads. */
const ENTRY_CAP = 10_000;
const BUDGET_MS = 50;
const ENTRY_INPUT_CAP = 512 * 1024;

/** A pack entry header: type and declared size, git's variable-length form. */
function header(type: number, size: number): Buffer {
  const bytes = [(type << 4) | (size & 0x0f)];
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes[bytes.length - 1]! |= 0x80;
    bytes.push(rest & 0x7f);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from(bytes);
}

/** `zlib` replaces the deflated `data`: a stream written by hand. `offset`: an OFS_DELTA entry's base offset bytes. */
type Entry = { type: number; data: Buffer; declared?: number; base?: string; zlib?: Buffer; offset?: Buffer };

function pack(entries: Entry[]): Uint8Array {
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const parts: Uint8Array[] = [head];
  for (const entry of entries) {
    parts.push(header(entry.type, entry.declared ?? entry.data.length));
    if (entry.type === OFS_DELTA) parts.push(entry.offset!);
    if (entry.type === REF_DELTA) parts.push(Buffer.from(entry.base!, 'hex'));
    parts.push(entry.zlib ?? deflateSync(entry.data, { level: 9 }));
  }
  parts.push(Buffer.alloc(20)); // the trailing checksum; the walk does not read it
  return new Uint8Array(Buffer.concat(parts));
}

/**
 * A zlib stream of `bytes` that inflates to nothing: empty stored blocks (5
 * bytes each), then a final empty block. Each block costs the inflate work
 * and none of the output bounds.
 */
function emptyBlocks(bytes: number): Buffer {
  const blocks = Math.ceil(bytes / 5);
  const body = Buffer.alloc(blocks * 5);
  for (let i = 0; i < blocks; i += 1) body.writeUInt16LE(0xffff, i * 5 + 3); // BFINAL 0, stored, LEN 0, NLEN ~0
  // zlib header, the blocks, a final empty fixed block, adler32 of no data.
  return Buffer.concat([Buffer.from([0x78, 0x9c]), body, Buffer.from([0x03, 0x00]), Buffer.from([0, 0, 0, 1])]);
}

const BASE = 'ab'.repeat(20);
const OTHER_BASE = 'cd'.repeat(20);
const zeros = (bytes: number) => Buffer.alloc(bytes);
const writtenTotal = () => inflates.reduce((sum, call) => sum + (call.written ?? 0), 0);
/** `bytes` held as chunks cut at `cuts` (offsets), the way the push gate holds a pack: never joined. */
const chunked = (bytes: Uint8Array, cuts: number[]) => {
  const edges = [0, ...cuts, bytes.length];
  return { chunks: edges.slice(1).map((end, i) => bytes.subarray(edges[i]!, end)), length: bytes.length };
};
/** `bytes` cut every `size` bytes. */
const every = (bytes: Uint8Array, size: number) => chunked(bytes, Array.from({ length: Math.ceil(bytes.length / size) - 1 }, (_, i) => (i + 1) * size));
const blob = (): Entry => ({ type: BLOB, data: Buffer.from('a new file\n') });
const delta = (base: string): Entry => ({ type: REF_DELTA, data: Buffer.from('a delta of a few bytes'), base });

beforeEach(() => {
  jest.useFakeTimers();
  inflates = [];
  afterInflate = () => {};
});

afterEach(() => {
  jest.useRealTimers();
});

describe('refDeltaBases', () => {
  test('a normal thin pack: the REF_DELTA base is named, each inflate bounded by its entry size', () => {
    const bases = refDeltaBases(pack([blob(), delta(BASE)]));
    expect(bases).toEqual([BASE]);
    expect(inflates.map((call) => call.maxOutputLength)).toEqual([11, 22]);
  });

  test('a zlib bomb entry that declares its size (16 MiB of zeros in a few KiB): the walk stops before it inflates and names no base', () => {
    const bomb = pack([{ type: BLOB, data: zeros(16 * MiB) }, delta(BASE)]);
    expect(bomb.length).toBeLessThan(32 * 1024);
    expect(refDeltaBases(bomb)).toEqual([]);
    expect(writtenTotal()).toBe(0);
  });

  test('a zlib bomb entry that declares 100 bytes: the inflate stops at 100 bytes, the pack is bad, no base after it is named', () => {
    const bomb = pack([{ type: BLOB, data: zeros(16 * MiB), declared: 100 }, delta(BASE)]);
    expect(refDeltaBases(bomb)).toEqual([]);
    expect(inflates).toHaveLength(1);
    expect(inflates[0]!.maxOutputLength).toBe(100);
    // It threw at the bound: no output was returned.
    expect(inflates[0]!.written).toBeNull();
  });

  test('entries each under the entry bound but over the push total together: the walk stops at the total and names no base after it', () => {
    const entries = Array.from({ length: 5 }, () => ({ type: BLOB, data: zeros(7 * MiB) }));
    expect(refDeltaBases(pack([...entries, delta(BASE)]))).toEqual([]);
    for (const call of inflates) expect(call.maxOutputLength).toBeLessThanOrEqual(MAX_WALK_ENTRY_BYTES);
    expect(writtenTotal()).toBeLessThanOrEqual(MAX_WALK_TOTAL_BYTES);
    expect(inflates).toHaveLength(4);
  });

  test('an OFS_DELTA base offset of 10 bytes (the most a 64-bit offset takes) is walked past; one of 11 stops the walk, the bases before it named', () => {
    /** An OFS_DELTA entry whose base offset takes `bytes` bytes: the continuation bit on each but the last. */
    const ofs = (bytes: number): Entry => ({
      type: OFS_DELTA,
      data: Buffer.from('a delta of a few bytes'),
      offset: Buffer.from(Array.from({ length: bytes }, (_, i) => (i < bytes - 1 ? 0x81 : 0x01))),
    });
    expect(refDeltaBases(pack([delta(BASE), ofs(10), delta(OTHER_BASE)]))).toEqual([BASE, OTHER_BASE]);
    expect(inflates).toHaveLength(3);
    inflates = [];
    expect(refDeltaBases(pack([delta(BASE), ofs(11), delta(OTHER_BASE)]))).toEqual([BASE]);
    // The entry with the longer offset is never inflated.
    expect(inflates).toHaveLength(1);
  });

  test('an entry that inflates to less than its declared size is a bad pack: the walk stops there', () => {
    expect(refDeltaBases(pack([delta(BASE), { type: BLOB, data: Buffer.from('short'), declared: 50 }, delta(OTHER_BASE)]))).toEqual([BASE]);
  });

  test(`a pack that declares more than ${ENTRY_CAP} entries is not walked: null, no inflate; ${ENTRY_CAP} entries are`, () => {
    const filler = (count: number) => Array.from({ length: count }, () => ({ type: BLOB, data: Buffer.alloc(0) }));
    expect(refDeltaBases(pack([...filler(ENTRY_CAP - 1), delta(BASE)]))).toEqual([BASE]);
    expect(inflates).toHaveLength(ENTRY_CAP);
    inflates = [];
    expect(refDeltaBases(pack([...filler(ENTRY_CAP), delta(BASE)]))).toBeNull();
    expect(inflates).toHaveLength(0);
  });

  test(`the clock passes ${BUDGET_MS} ms mid-walk: the bases found before it are named, and no inflate starts after it`, () => {
    afterInflate = (made) => {
      if (made === 2) jest.advanceTimersByTime(BUDGET_MS);
    };
    expect(refDeltaBases(pack([blob(), delta(BASE), blob(), delta(OTHER_BASE)]))).toEqual([BASE]);
    expect(inflates).toHaveLength(2);
  });

  test('an entry whose compressed data runs past 512 KiB stops the walk: no inflate reads more than 512 KiB, the bases before it are named', () => {
    // 600 KiB of empty blocks in one entry that declares 0 bytes: no output bound applies to it.
    const padded = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(600 * 1024) }, delta(OTHER_BASE)]);
    expect(refDeltaBases(padded)).toEqual([BASE]);
    expect(inflates).toHaveLength(2);
    for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
    // The same blocks under the cap are a valid empty entry: the walk goes on.
    inflates = [];
    expect(refDeltaBases(pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(400 * 1024) }, delta(OTHER_BASE)]))).toEqual([
      BASE,
      OTHER_BASE,
    ]);
  });

  describe('a pack held as chunks (the push gate never joins one)', () => {
    test('cut at any one offset, or into 1-byte chunks: the same bases as the whole pack', () => {
      const whole = pack([blob(), delta(BASE), blob(), delta(OTHER_BASE)]);
      for (let cut = 1; cut < whole.length; cut += 1) expect(refDeltaBases(chunked(whole, [cut]))).toEqual([BASE, OTHER_BASE]);
      expect(refDeltaBases(every(whole, 1))).toEqual([BASE, OTHER_BASE]);
    });

    test('an entry whose zlib stream crosses a chunk edge is inflated from one window of at most 512 KiB; a stream past 512 KiB still stops the walk', () => {
      const under = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(400 * 1024) }, delta(OTHER_BASE)]);
      expect(refDeltaBases(every(under, 64 * 1024))).toEqual([BASE, OTHER_BASE]);
      for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
      inflates = [];
      const over = pack([delta(BASE), { type: BLOB, data: Buffer.alloc(0), zlib: emptyBlocks(600 * 1024) }, delta(OTHER_BASE)]);
      expect(refDeltaBases(every(over, 64 * 1024))).toEqual([BASE]);
      for (const call of inflates) expect(call.input).toBeLessThanOrEqual(ENTRY_INPUT_CAP);
    });

    test('the size bound holds on chunks: a bomb that declares its size, cut into 100-byte chunks, is never inflated', () => {
      const bomb = pack([{ type: BLOB, data: zeros(16 * MiB) }, delta(BASE)]);
      expect(refDeltaBases(every(bomb, 100))).toEqual([]);
      expect(writtenTotal()).toBe(0);
    });
  });
});
