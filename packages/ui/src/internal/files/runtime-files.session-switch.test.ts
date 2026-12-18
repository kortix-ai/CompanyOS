/**
 * A file operation stays on the session open when it started. The page can
 * switch to another session while the operation awaits its volume lookup: a
 * Copy resolved its source again after that await and wrote session B's bytes
 * into session A's volume.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';

type Box = 'stopped' | 'running' | 'no volume';
const boxes: Record<string, Box> = {};
const lookups: string[] = [];
const volumeReads: string[] = [];
const driveReads: string[] = [];
const boxCalls: string[] = [];
const writes: Array<{ session: string; path: string; body: string }> = [];
const zipped: Array<{ name: string; blob: Blob }> = [];
let held: { session: string; reached: () => void; release: Promise<void> } | null = null;

const realSdk = await import('@kortix/sdk');
const { ApiError } = realSdk;
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  getWorkspaceVolume: async (_p: string, session: string) => {
    lookups.push(session);
    if (held?.session === session) {
      held.reached();
      await held.release;
    }
    const box = boxes[session];
    if (box === 'no volume') throw new ApiError('none', { status: 404, code: 'no_workspace_volume' });
    return { name: `kws-${session}`, region: null, mount: '/workspace', box, writable: box === 'stopped' };
  },
  listWorkspaceVolumeFiles: async (_p: string, session: string, path: string) => {
    volumeReads.push(`${session} list ${path}`);
    return [{ name: 'a.md', path: `${path}/a.md`, type: 'file', size: 1, mtime: 1 }];
  },
  readWorkspaceVolumeFile: async (_p: string, session: string, path: string) => {
    volumeReads.push(`${session} ${path}`);
    return { blob: new Blob([`bytes of ${session}`]), version: '"v1"' };
  },
  writeWorkspaceVolumeFile: async (_p: string, session: string, path: string, body: Blob) => {
    writes.push({ session, path, body: await body.text() });
    return { path, size: body.size, version: 'v2' };
  },
  readDriveFile: async (driveId: string, path: string) => {
    driveReads.push(`${driveId} ${path}`);
    return { blob: new Blob([`bytes of ${driveId}`]) };
  },
  readFile: async (path: string) => (boxCalls.push(`read ${path}`), { type: 'text', content: 'box' }),
  readBlob: async (path: string) => (boxCalls.push(`read ${path}`), new Blob(['box'])),
  copyFile: async (from: string, to: string) => (boxCalls.push(`copy ${from} ${to}`), [{ path: to, size: 1 }]),
}));
mock.module('jszip', () => ({
  default: class {
    file(name: string, blob: Blob) {
      zipped.push({ name, blob });
    }
    generateAsync() {
      return Promise.resolve(new Blob([]));
    }
  },
}));
URL.createObjectURL = () => 'blob:zip';
// The download's link click: the only DOM it touches.
Object.defineProperty(globalThis, 'document', {
  configurable: true,
  value: { createElement: () => ({ click() {} }), body: { appendChild() {}, removeChild() {} } },
});

const { FilesScopeChangedError, setSessionDriveFilesScope } = await import('./session-drive-files');
const files = await import('./runtime-files');

const queryClient = new QueryClient();
const undos: Array<() => void> = [];
afterEach(() => {
  while (undos.length) undos.pop()?.();
  queryClient.clear();
  held = null;
  for (const list of [lookups, volumeReads, driveReads, boxCalls, writes, zipped]) list.length = 0;
});

/** The session page of `session`, with its own drive mounted at /drives/me. */
function open(session: string, box: Box) {
  boxes[session] = box;
  const mounts = [{ driveId: `drive-${session}`, mountPath: '/drives/me', subdir: '' }];
  undos.push(setSessionDriveFilesScope({ projectId: 'p1', sessionId: session, queryClient, knownMounts: async () => mounts }));
}

/** Holds `session`'s next volume lookup; resolves once an operation awaits it, with its release. */
function holdLookup(session: string): Promise<() => void> {
  let release!: () => void;
  const releasing = new Promise<void>((resolve) => (release = resolve));
  return new Promise((reached) => {
    held = { session, reached: () => reached(release), release: releasing };
  });
}

/** Starts `operation` in session A, switches the page to B while A's volume lookup is pending, then lets it finish. */
async function switchDuring<T>(operation: () => Promise<T>, boxOfA: Box, boxOfB: Box = 'stopped'): Promise<PromiseSettledResult<T>> {
  queryClient.clear();
  open('A', boxOfA);
  boxes.B = boxOfB;
  const pending = holdLookup('A');
  const result = Promise.allSettled([operation()]);
  const release = await pending;
  open('B', boxOfB);
  release();
  return (await result)[0];
}

describe('a file operation stays on the session open when it started', () => {
  test('Copy, the page switched to B during the destination lookup: A’s bytes land in A, nothing of B is read', async () => {
    const result = await switchDuring(() => files.copyFile('/workspace/notes.md', '/workspace/notes copy.md'), 'stopped');
    expect(result.status).toBe('fulfilled');
    expect(writes).toEqual([{ session: 'A', path: '/workspace/notes copy.md', body: 'bytes of A' }]);
    expect(volumeReads).toEqual(['A /workspace/notes.md']);
    expect(lookups).not.toContain('B');
    expect(boxCalls).toEqual([]);
  });

  test('Copy from a drive file of A, the page switched to B: the bytes come from A’s drive', async () => {
    const result = await switchDuring(() => files.copyFile('/drives/me/cat.gif', '/workspace/cat.gif'), 'stopped');
    expect(result.status).toBe('fulfilled');
    expect(driveReads).toEqual(['drive-A /cat.gif']);
    expect(writes).toEqual([{ session: 'A', path: '/workspace/cat.gif', body: 'bytes of drive-A' }]);
  });

  test('a box step after the switch (A runs, or has no volume) would reach B’s runtime: it stops, nothing is read or written', async () => {
    for (const box of ['running', 'no volume'] as const) {
      const copy = await switchDuring(() => files.copyFile('/workspace/a.md', '/workspace/b.md'), box);
      expect(copy.status === 'rejected' && copy.reason).toBeInstanceOf(FilesScopeChangedError);
    }
    const read = await switchDuring(() => files.readFile('/workspace/a.md'), 'no volume');
    expect(read.status === 'rejected' && read.reason).toBeInstanceOf(FilesScopeChangedError);
    expect(boxCalls).toEqual([]);
    expect(writes).toEqual([]);
  });

  test('a read while A runs comes from A’s volume, the page switched or not', async () => {
    const read = await switchDuring(() => files.readFile('/workspace/a.md'), 'running');
    expect(read).toEqual({ status: 'fulfilled', value: { type: 'text', content: 'bytes of A', revision: '"v1"' } });
    expect(volumeReads).toEqual(['A /workspace/a.md']);
  });

  test('a folder download, the page switched to B during the listing: the zip holds A’s files only', async () => {
    const result = await switchDuring(() => files.downloadDirectory('/workspace/out'), 'stopped');
    expect(result).toEqual({ status: 'fulfilled', value: undefined });
    expect(volumeReads).toEqual(['A list /workspace/out', 'A /workspace/out/a.md']);
    expect(await Promise.all(zipped.map(async ({ name, blob }) => `${name}: ${await blob.text()}`))).toEqual(['a.md: bytes of A']);
  });

  test('without a switch the same operations still go through: the guard stops only a switched one', async () => {
    open('A', 'no volume');
    expect(await files.copyFile('/workspace/a.md', '/workspace/b.md')).toEqual([{ path: '/workspace/b.md', size: 1 }]);
    expect(await files.readFile('/workspace/a.md')).toEqual({ type: 'text', content: 'box' });
    expect(boxCalls).toEqual(['copy /workspace/a.md /workspace/b.md', 'read /workspace/a.md']);
  });
});
