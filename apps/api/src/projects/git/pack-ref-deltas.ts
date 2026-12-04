// Pure pack reading for the push gate (push-manifest-check.ts): no I/O.

import { inflateSync } from 'node:zlib';

/**
 * The most one entry may inflate to in the walk: 8 MiB (8,388,608 bytes).
 * Source files, config and their deltas are far smaller; a larger entry only
 * loses the pre-fetch.
 */
export const MAX_WALK_ENTRY_BYTES = 8 * 1024 * 1024;
/**
 * The most the whole walk of one push may inflate to: 32 MiB (33,554,432
 * bytes), the size of the largest pack the gate reads. The walk runs in the
 * API process and a synchronous inflate ignores the check's timer, so this
 * bounds both its memory and its time. A larger pack only loses the pre-fetch.
 */
export const MAX_WALK_TOTAL_BYTES = 32 * 1024 * 1024;

/**
 * The base object ids of a pack's REF_DELTA entries: what a thin pack expects
 * the receiver to already hold. Walking needs each entry's compressed length,
 * which only inflating it reveals, so each inflate is bounded by the entry's
 * declared size, MAX_WALK_ENTRY_BYTES and what is left of
 * MAX_WALK_TOTAL_BYTES.
 *
 * Null ("no bases known") when the pack cannot be walked within those bounds:
 * an unknown version, a truncated entry, an entry larger than either bound,
 * or an entry whose data does not inflate to its declared size (a bad pack).
 * The caller then pre-fetches nothing: `git index-pack` in a child process
 * and the missing-object fetch rounds find the bases.
 */
export function refDeltaBases(pack: Uint8Array): string[] | null {
  const buf = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'PACK') return null;
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = buf.readUInt32BE(8);
  const bases = new Set<string>();
  let offset = 12;
  let inflatedLeft = MAX_WALK_TOTAL_BYTES;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset >= buf.length) return null;
    let byte = buf[offset++]!;
    const type = (byte >> 4) & 7;
    // The declared size: the inflated size of the object, or of the delta.
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (offset >= buf.length || shift > 49) return null;
      byte = buf[offset++]!;
      size += (byte & 0x7f) * 2 ** shift;
    }
    if (size > MAX_WALK_ENTRY_BYTES || size > inflatedLeft) return null;
    if (type === 6) {
      // OFS_DELTA: a variable-length offset back into this pack.
      do {
        if (offset >= buf.length) return null;
        byte = buf[offset++]!;
      } while (byte & 0x80);
    } else if (type === 7) {
      if (offset + 20 > buf.length) return null;
      bases.add(buf.toString('hex', offset, offset + 20));
      offset += 20;
    }
    try {
      // Past `maxOutputLength` the inflate stops and throws: it never writes more.
      const inflated = inflateSync(buf.subarray(offset), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as {
        buffer: Buffer;
        engine: { bytesWritten: number };
      };
      if (inflated.buffer.length !== size) return null;
      offset += inflated.engine.bytesWritten;
      inflatedLeft -= size;
    } catch {
      return null;
    }
  }
  return [...bases];
}
