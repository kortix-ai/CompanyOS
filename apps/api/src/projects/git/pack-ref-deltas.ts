// Pure pack reading for the push gate (push-manifest-check.ts): no I/O.

import { inflateSync } from 'node:zlib';
import { byteChunks, ChunkCursor, type ByteChunks } from '../../shared/byte-chunks';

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
/**
 * The most bytes an OFS_DELTA entry's base offset may take: 10. A 64-bit
 * offset takes at most 10 bytes of 7 bits, and git writes no longer one. A
 * longer one stops the walk: no entry header reads more than a few bytes.
 */
export const MAX_WALK_OFS_OFFSET_BYTES = 10;
/** The walk's time budget, read before each entry. */
export const MAX_WALK_MILLIS = 50;

/**
 * The base object ids of a pack's REF_DELTA entries: what a thin pack expects
 * the receiver to already hold. Walking needs each entry's compressed length,
 * which only inflating it reveals, so the walk runs in the API process and is
 * bounded: each inflate reads at most MAX_WALK_ENTRY_INPUT_BYTES and writes at
 * most min(the entry's declared size, MAX_WALK_ENTRY_BYTES, what is left of
 * MAX_WALK_TOTAL_BYTES), and no entry starts after MAX_WALK_MILLIS. An entry's
 * header is at most 8 bytes of type and size, then at most
 * MAX_WALK_OFS_OFFSET_BYTES of OFS_DELTA offset or 20 of REF_DELTA base. The
 * longest the walk holds the event loop is that budget plus one entry's
 * inflates (at most two, below).
 *
 * The pack may be held as chunks (the push gate's blocks): nothing is joined.
 * An entry is first inflated from the view of the chunk it starts in. Only
 * when its zlib stream runs past that chunk's end is it inflated again, from
 * one copy of at most MAX_WALK_ENTRY_INPUT_BYTES that spans the chunks: at
 * most one such copy per chunk edge, since one entry crosses each edge.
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
export function refDeltaBases(pack: Uint8Array | ByteChunks): string[] | null {
  const bytes = pack instanceof Uint8Array ? byteChunks(pack) : pack;
  const at = new ChunkCursor(bytes);
  const total = bytes.length;
  if (total < 12) return null;
  const head = asBuffer(at.range(0, 12));
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'PACK') return null;
  const version = head.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = head.readUInt32BE(8);
  if (count > MAX_WALK_ENTRIES) return null;
  const bases = new Set<string>();
  const found = () => [...bases];
  const started = performance.now();
  let offset = 12;
  let inflatedLeft = MAX_WALK_TOTAL_BYTES;
  for (let entry = 0; entry < count; entry += 1) {
    if (offset >= total || performance.now() - started >= MAX_WALK_MILLIS) return found();
    let byte = at.byteAt(offset++);
    if (byte === undefined) return found();
    const type = (byte >> 4) & 7;
    // The declared size: the inflated size of the object, or of the delta.
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      if (shift > 49) return found();
      byte = at.byteAt(offset++);
      if (byte === undefined) return found();
      size += (byte & 0x7f) * 2 ** shift;
    }
    if (size > MAX_WALK_ENTRY_BYTES || size > inflatedLeft) return found();
    if (type === 6) {
      // OFS_DELTA: a variable-length offset back into this pack, at most MAX_WALK_OFS_OFFSET_BYTES long.
      let offsetBytes = 0;
      do {
        if (offsetBytes === MAX_WALK_OFS_OFFSET_BYTES) return found();
        offsetBytes += 1;
        byte = at.byteAt(offset++);
        if (byte === undefined) return found();
      } while (byte & 0x80);
    } else if (type === 7) {
      if (offset + 20 > total) return found();
      const base = asBuffer(at.range(offset, offset + 20));
      if (base.length < 20) return found();
      bases.add(base.toString('hex'));
      offset += 20;
    }
    const read = inflateEntry(at, offset, Math.min(total, offset + MAX_WALK_ENTRY_INPUT_BYTES), size);
    if (read === null) return found();
    offset += read;
    inflatedLeft -= size;
  }
  return found();
}

/**
 * Inflate the entry whose zlib stream starts at `offset` and may run to
 * `end` (at most MAX_WALK_ENTRY_INPUT_BYTES on): the compressed bytes it
 * read, or null (a bad stream, one that does not inflate to `size`, or one
 * longer than the input bound). First from the view of the chunk it starts
 * in; when the stream runs past that chunk, once more from one copy of
 * [offset, end).
 */
function inflateEntry(at: ChunkCursor, offset: number, end: number, size: number): number | null {
  const view = at.viewAt(offset, end - offset);
  const first = inflateOne(view, size);
  if (first !== 'truncated') return first;
  if (offset + view.length >= end) return null;
  const second = inflateOne(at.range(offset, end), size);
  return second === 'truncated' ? null : second;
}

/** One bounded inflate of `input`: the bytes it read, null for a bad stream or size, 'truncated' when the stream runs past `input`. */
function inflateOne(input: Uint8Array, size: number): number | null | 'truncated' {
  try {
    // Past `maxOutputLength` the inflate stops and throws.
    const inflated = inflateSync(asBuffer(input), { info: true, maxOutputLength: Math.max(size, 1) }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    return inflated.buffer.length === size ? inflated.engine.bytesWritten : null;
  } catch (error) {
    // zlib names a stream cut short by its input Z_BUF_ERROR.
    return (error as { code?: unknown }).code === 'Z_BUF_ERROR' ? 'truncated' : null;
  }
}

/** A Buffer over the same memory as `bytes`: no copy. */
function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
