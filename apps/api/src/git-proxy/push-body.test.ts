/**
 * The default bounds of one push body, as numbers, on a fake clock: the
 * command section has 10 s, the pack 60 s from the first pack read, and the
 * upstream 60 s to take the bytes the gate holds. A push holds its command
 * section plus whole blocks, the first one 64 KiB. The gate's answers to each
 * (408, 502, 503) are covered over HTTP by receive-pack-gate.test.ts.
 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { PushBody, type ParsedCommands } from './push-body';
import { pushBufferHeld } from './push-buffer-budget';

const KiB = 1024;
const MAX_PACK = 32 * 1024 * KiB;
const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
const COMMANDS = Buffer.from(pkt(`${'0'.repeat(40)} ${'a'.repeat(39)}1 refs/heads/feature\0report-status\n`) + '0000', 'latin1');
/** The first 100 bytes of a pack: PACK, version 2, no entry, filler. */
const PACK_START = Buffer.concat([Buffer.from('PACK\0\0\0\x02\0\0\0\0', 'latin1'), Buffer.alloc(88, 7)]);
const FIRST_CHUNK = new Uint8Array(Buffer.concat([COMMANDS, PACK_START]));

let bodies: PushBody[] = [];

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  for (const body of bodies) body.release();
  bodies = [];
  jest.useRealTimers();
});

/** A push whose client sends `chunks`, then ends (`end`) or sends nothing more. */
function push(chunks: Uint8Array[], end: boolean): PushBody {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (end) controller.close();
    },
  });
  const body = new PushBody(stream, 'acc-bounds');
  bodies.push(body);
  return body;
}

/** Whether `work` settled once the callbacks pending now ran; the clock does not move. */
async function settled(work: Promise<unknown>): Promise<boolean> {
  let done = false;
  work.then(
    () => (done = true),
    () => (done = true),
  );
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
  return done;
}

async function commandsOf(body: PushBody): Promise<ParsedCommands> {
  const read = await body.readCommands();
  if (read.status !== 'ok') throw new Error(`commands not read: ${read.status}`);
  return read.parsed;
}

test('the command section has 10 s: at 9,999 ms the read still waits, at 10,000 ms the push is stalled', async () => {
  const read = push([], false).readCommands();
  jest.advanceTimersByTime(9_999);
  expect(await settled(read)).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await read).toEqual({ status: 'stalled' });
});

test('the pack has 60 s from its first read, and the push holds its command section plus one 64 KiB block; at the deadline it is stalled, and on release every byte goes back', async () => {
  const body = push([FIRST_CHUNK], false);
  const read = body.readPack(MAX_PACK, await commandsOf(body));
  expect(await settled(read)).toBe(false);
  expect(pushBufferHeld()).toEqual({ total: COMMANDS.length + 64 * KiB, accounts: 1 });
  jest.advanceTimersByTime(59_999);
  expect(await settled(read)).toBe(false);
  jest.advanceTimersByTime(1);
  expect(await read).toEqual({ kind: 'stalled' });
  body.release();
  expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
});

test('the upstream has 60 s to take the bytes the gate holds: at 60,000 ms the upload is aborted', async () => {
  const body = push([FIRST_CHUNK], true);
  expect((await body.readPack(MAX_PACK, await commandsOf(body))).kind).toBe('read');
  const { signal } = body.forward();
  jest.advanceTimersByTime(59_999);
  expect(signal.aborted).toBe(false);
  jest.advanceTimersByTime(1);
  expect(signal.aborted).toBe(true);
});

test('an upstream that took every held byte is never aborted, however long the rest takes', async () => {
  const body = push([FIRST_CHUNK], true);
  expect((await body.readPack(MAX_PACK, await commandsOf(body))).kind).toBe('read');
  const { body: upload, signal } = body.forward();
  const reader = upload.getReader();
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) bytes += next.value.length;
  expect(bytes).toBe(FIRST_CHUNK.length);
  expect(pushBufferHeld()).toEqual({ total: 0, accounts: 0 });
  jest.advanceTimersByTime(120_000);
  expect(signal.aborted).toBe(false);
});
