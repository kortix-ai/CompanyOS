// The walk of a pushed pack's REF_DELTA bases, on packs built byte by byte.
// It runs in the API process on client bytes, so every inflate it makes is
// recorded: none may write past the per-entry or the per-push bound.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { deflateSync } from 'node:zlib';

/** The bound and output size of every inflate the walk made. */
let inflates: Array<{ maxOutputLength: number | undefined; written: number | null }> = [];
const realZlib = await import('node:zlib');
// Kept before the mock: the mock replaces the export on the module itself.
const realInflateSync = realZlib.inflateSync;
mock.module('node:zlib', () => ({
  ...realZlib,
  inflateSync: (data: Buffer, opts: { maxOutputLength?: number; info?: boolean }) => {
    const call: { maxOutputLength: number | undefined; written: number | null } = { maxOutputLength: opts?.maxOutputLength, written: null };
    inflates.push(call);
    const result = realInflateSync(data, opts as never) as unknown as { buffer?: Uint8Array; length?: number };
    call.written = result.buffer ? result.buffer.length : (result.length ?? null);
    return result;
  },
}));
const { MAX_WALK_ENTRY_BYTES, MAX_WALK_TOTAL_BYTES, refDeltaBases } = await import('./pack-ref-deltas');

const MiB = 1024 * 1024;
const BLOB = 3;
const REF_DELTA = 7;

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

type Entry = { type: number; data: Buffer; declared?: number; base?: string };

function pack(entries: Entry[]): Uint8Array {
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);
  const parts: Uint8Array[] = [head];
  for (const entry of entries) {
    parts.push(header(entry.type, entry.declared ?? entry.data.length));
    if (entry.type === REF_DELTA) parts.push(Buffer.from(entry.base!, 'hex'));
    parts.push(deflateSync(entry.data, { level: 9 }));
  }
  parts.push(Buffer.alloc(20)); // the trailing checksum; the walk does not read it
  return new Uint8Array(Buffer.concat(parts));
}

const BASE = 'ab'.repeat(20);
const zeros = (bytes: number) => Buffer.alloc(bytes);
const writtenTotal = () => inflates.reduce((sum, call) => sum + (call.written ?? 0), 0);

beforeEach(() => {
  inflates = [];
});

describe('refDeltaBases', () => {
  test('a normal thin pack: the REF_DELTA base is named, each inflate bounded by its entry size', () => {
    const bases = refDeltaBases(pack([
      { type: BLOB, data: Buffer.from('a new file\n') },
      { type: REF_DELTA, data: Buffer.from('a delta of a few bytes'), base: BASE },
    ]));
    expect(bases).toEqual([BASE]);
    expect(inflates.map((call) => call.maxOutputLength)).toEqual([11, 22]);
  });

  test('a zlib bomb entry that declares its size (16 MiB of zeros in a few KiB): the walk stops before it inflates, null', () => {
    const bomb = pack([
      { type: BLOB, data: zeros(16 * MiB) },
      { type: REF_DELTA, data: Buffer.from('delta'), base: BASE },
    ]);
    expect(bomb.length).toBeLessThan(32 * 1024);
    expect(refDeltaBases(bomb)).toBeNull();
    expect(writtenTotal()).toBe(0);
  });

  test('a zlib bomb entry that declares 100 bytes: the inflate stops at 100 bytes, the pack is bad, null', () => {
    const bomb = pack([
      { type: BLOB, data: zeros(16 * MiB), declared: 100 },
      { type: REF_DELTA, data: Buffer.from('delta'), base: BASE },
    ]);
    expect(refDeltaBases(bomb)).toBeNull();
    expect(inflates).toHaveLength(1);
    expect(inflates[0]!.maxOutputLength).toBe(100);
    // It threw at the bound: no output was returned.
    expect(inflates[0]!.written).toBeNull();
  });

  test('entries each under the entry bound but over the push total together: the walk stops at the total, null', () => {
    const entries = Array.from({ length: 5 }, () => ({ type: BLOB, data: zeros(7 * MiB) }));
    expect(refDeltaBases(pack([...entries, { type: REF_DELTA, data: Buffer.from('delta'), base: BASE }]))).toBeNull();
    for (const call of inflates) expect(call.maxOutputLength).toBeLessThanOrEqual(MAX_WALK_ENTRY_BYTES);
    expect(writtenTotal()).toBeLessThanOrEqual(MAX_WALK_TOTAL_BYTES);
    expect(inflates).toHaveLength(4);
  });

  test('an entry that inflates to less than its declared size is a bad pack: null', () => {
    expect(refDeltaBases(pack([{ type: BLOB, data: Buffer.from('short'), declared: 50 }]))).toBeNull();
  });
});
