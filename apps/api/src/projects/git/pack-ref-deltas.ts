// Pure pack reading for the push gate (push-manifest-check.ts): no I/O.

import { inflateSync } from 'node:zlib';

/**
 * The most one entry may inflate to in the walk: 8 MiB (8,388,608 bytes).
 * Source files, config and their deltas are far smaller.
 */
export const MAX_WALK_ENTRY_BYTES = 8 * 1024 * 1024;
/**
 * The most the whole walk of one push may inflate to: 32 MiB (33,554,432
 * bytes), the size of the largest pack the gate reads. It bounds the walk's
 * memory.
 */
export const MAX_WALK_TOTAL_BYTES = 32 * 1024 * 1024;
/**
 * The most compressed bytes one entry's inflate may read: 512 KiB. A zlib
 * stream of empty deflate blocks inflates to nothing, so no output bound
 * applies to it, and one synchronous inflate cannot be stopped by the clock:
 * 32 MiB of such blocks took 2.9 s in one call (Bun 1.4.3). 512 KiB of them
 * takes about 46 ms.
 */
export const MAX_WALK_ENTRY_INPUT_BYTES = 512 * 1024;
/** The most entries a pack may declare and still be walked. */
export const MAX_WALK_ENTRIES = 10_000;
/** The walk's time budget, read before each entry. */
export const MAX_WALK_MILLIS = 50;

/**
 * The base object ids of a pack's REF_DELTA entries: what a thin pack expects
 * the receiver to already hold. Walking needs each entry's compressed length,
 * which only inflating it reveals, so the walk runs in the API process and is
 * bounded: each inflate reads at most MAX_WALK_ENTRY_INPUT_BYTES and writes at
 * most min(the entry's declared size, MAX_WALK_ENTRY_BYTES, what is left of
 * MAX_WALK_TOTAL_BYTES), and no entry starts after MAX_WALK_MILLIS. The
 * longest the walk holds the event loop is that budget plus one entry.
 *
 * Past a bound, or at an entry it cannot read (truncated, or not inflating to
 * its declared size), the walk stops and returns the bases it found before
 * that entry: the caller fetches them by id, so a partial list never changes
 * a decision. Null ("no bases known") for bytes that are not a pack, an
 * unknown version, or a pack that declares more than MAX_WALK_ENTRIES
 * entries (nothing is inflated). `git index-pack` does not name a missing
 * base, so a delta after the stop indexes only when the mirror already holds
 * its base; otherwise the push check cannot decide that push.
 */
export function refDeltaBases(pack: Uint8Array): string[] | null {
  const buf = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PACK') return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = buf.readUInt32BE(8);
  if (count > MAX_WALK_ENTRIES) return null;
  const bases = new Set<string>();
  const found = () => [...bases];
  const started = performance.now();
  let offset = 12;
  let inflatedLeft = MAX_WALK_TOTAL_BYTES;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset >= buf.length || performance.now() - started >= MAX_WALK_MILLIS) return found();
    let byte = buf[offset++]!;
    const type = (byte >> 4) & 7;
    // The declared size: the inflated size of the object, or of the delta.
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (offset >= buf.length || shift > 49) return found();
      byte = buf[offset++]!;
      size += (byte & 0x7f) * 2 ** shift;
    }
    if (size > MAX_WALK_ENTRY_BYTES || size > inflatedLeft) return found();
    if (type === 6) {
      // OFS_DELTA: a variable-length offset back into this pack.
      do {
        if (offset >= buf.length) return found();
        byte = buf[offset++]!;
      } while (byte & 0x80);
    } else if (type === 7) {
      if (offset + 20 > buf.length) return found();
      bases.add(buf.toString('hex', offset, offset + 20));
      offset += 20;
    }
    try {
      // A stream longer than the input slice throws; past `maxOutputLength` the inflate stops and throws.
      const input = buf.subarray(offset, offset + MAX_WALK_ENTRY_INPUT_BYTES);
      const inflated = inflateSync(input, { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as {
        buffer: Buffer;
        engine: { bytesWritten: number };
      };
      if (inflated.buffer.length !== size) return found();
      offset += inflated.engine.bytesWritten;
      inflatedLeft -= size;
    } catch {
      return found();
    }
  }
  return found();
}
