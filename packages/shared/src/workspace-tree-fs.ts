/**
 * The session tree on disk (One Tree Plan P2; the contract and the pure plan
 * are in `workspace-tree.ts`): lay it out, bring it up to date, list what the
 * box changed. kortixd runs {@link syncSessionTree} at boot and when a turn
 * starts; `kortix config pull` runs the same code. Node only.
 *
 * Safety rules:
 * - A file the tree did not put there, or that changed since, is never
 *   written over or removed. Each write checks the file again just before it.
 * - A write is a temporary file in the tree's own folder and a rename, so no
 *   reader sees half a file.
 * - A path never leaves the tree: every folder on the way is a real folder.
 * - The state file is written before the first write (`pending`) and after
 *   the last. One process at a time holds the lock.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGunzip } from 'node:zlib';
import {
  LOCAL_OTHER,
  planSessionTree,
  sessionTreeEdits,
  SESSION_TREE_MAX_ARCHIVE_BYTES,
  SESSION_TREE_META_DIR,
  SESSION_TREE_STATE_PATH,
  treePathRefused,
  type LocalSide,
  type SessionTreeAnswer,
  type SessionTreeEdits,
  type SessionTreeEntry,
  type SessionTreeFile,
  type SessionTreeRequest,
  type SessionTreeState,
} from './workspace-tree';

const PARALLEL = 16;

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

// ─── state ───────────────────────────────────────────────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tree's state under `dir`, or null: no tree was laid out there (or its state does not read). */
export async function readSessionTreeState(dir: string): Promise<SessionTreeState | null> {
  try {
    return parseState(await readFile(join(dir, SESSION_TREE_STATE_PATH), 'utf8'));
  } catch {
    return null;
  }
}

/** {@link readSessionTreeState}, synchronous: a command decides by it before it runs. */
export function readSessionTreeStateSync(dir: string): SessionTreeState | null {
  try {
    return parseState(readFileSync(join(dir, SESSION_TREE_STATE_PATH), 'utf8'));
  } catch {
    return null;
  }
}

function parseState(text: string): SessionTreeState | null {
  const raw = JSON.parse(text) as Partial<SessionTreeState>;
  const strings = [raw.workspace_id, raw.session_id, raw.version, raw.view].every((value) => typeof value === 'string');
  return raw.format === 1 && strings && isRecord(raw.files) && isRecord(raw.behind) ? (raw as SessionTreeState) : null;
}

export async function writeSessionTreeState(dir: string, state: SessionTreeState): Promise<void> {
  await replaceFile(dir, join(dir, SESSION_TREE_STATE_PATH), JSON.stringify(state));
}

let tempSeq = 0;
const tempPath = (dir: string) => join(dir, SESSION_TREE_META_DIR, `in-${process.pid}-${++tempSeq}`);

/** Write `body` as `full` in one step: a temporary file in the tree's folder, then a rename. */
async function replaceFile(dir: string, full: string, body: string | Uint8Array, mode?: number): Promise<void> {
  const tmp = tempPath(dir);
  await mkdir(dirname(tmp), { recursive: true });
  try {
    await writeFile(tmp, body, { flag: 'wx' });
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, full);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

// ─── the lock ────────────────────────────────────────────────────────────────

/** This boot of this computer: a lock from another one is stale, whatever its pid says. */
function bootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'no-boot-id';
  }
}

function lockIsStale(text: string): boolean {
  const [pid, boot] = text.split(' ');
  if (boot !== bootId()) return true;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** The process that holds a lock now, by its folder. A pid alone would let two syncs of one process in at once. */
const heldHere = new Set<string>();

/**
 * `work` with the tree of `dir` locked against every other sync and push.
 * Waits up to `waitMs`, then answers null.
 */
export async function withSessionTreeLock<T>(dir: string, waitMs: number, work: () => Promise<T>): Promise<{ value: T } | null> {
  const lock = join(dir, SESSION_TREE_META_DIR, 'lock');
  await mkdir(dirname(lock), { recursive: true });
  const mine = `${process.pid} ${bootId()}`;
  const until = Date.now() + waitMs;
  for (;;) {
    if (!heldHere.has(lock)) {
      heldHere.add(lock);
      try {
        const handle = await open(lock, 'wx');
        await handle.writeFile(mine);
        await handle.close();
        break;
      } catch (error) {
        heldHere.delete(lock);
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const text = await readFile(lock, 'utf8').catch(() => null);
        // An empty lock is one another process just made: it is not stale until it is old.
        const old = text === '' ? await lstat(lock).then((s) => Date.now() - s.mtimeMs > 10_000, () => false) : false;
        if (text !== null && (old || (text !== '' && (text === mine || lockIsStale(text))))) {
          // One of the waiting processes moves it away; the others find it gone.
          const aside = tempPath(dir);
          await rename(lock, aside).then(() => rm(aside, { force: true }), () => undefined);
          continue;
        }
      }
    }
    if (Date.now() >= until) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try {
    return { value: await work() };
  } finally {
    await rm(lock, { force: true }).catch(() => undefined);
    heldHere.delete(lock);
  }
}

// ─── reading the disk ────────────────────────────────────────────────────────

async function sha256Of(full: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(full)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** What is on disk under `dir`, by repository path. A file as its state entry left it (size and time) is not read. */
class Disk {
  /** Folders known to be real folders in the tree. */
  private readonly folders = new Map<string, Promise<boolean>>();

  constructor(private readonly dir: string) {}

  full(path: string): string {
    return join(this.dir, ...path.split('/'));
  }

  /** Every folder on the way to `path` is a folder and no link, or is not there yet. */
  async reachable(path: string): Promise<boolean> {
    const at = path.lastIndexOf('/');
    if (at < 0) return true;
    const folder = path.slice(0, at);
    let known = this.folders.get(folder);
    if (!known) {
      known = this.reachable(folder).then(async (ok) => {
        if (!ok) return false;
        const entry = await lstat(this.full(folder)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
        return entry === null || entry.isDirectory();
      });
      this.folders.set(folder, known);
    }
    return known;
  }

  /** The file at `path`: its entry, null for nothing there, `other` for what is no plain file or lies behind a link. */
  async side(path: string, known?: SessionTreeEntry): Promise<SessionTreeEntry | null | typeof LOCAL_OTHER> {
    if (!(await this.reachable(path))) return LOCAL_OTHER;
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      entry = await lstat(this.full(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
    if (!entry.isFile()) return LOCAL_OTHER;
    if (known && known[1] === entry.size && known[2] === entry.mtimeMs) return known;
    return [await sha256Of(this.full(path)), entry.size, entry.mtimeMs];
  }

  /** The sides of `paths`. */
  async sides(paths: Iterable<string>, files: Record<string, SessionTreeEntry>): Promise<Map<string, SessionTreeEntry | null | typeof LOCAL_OTHER>> {
    const out = new Map<string, SessionTreeEntry | null | typeof LOCAL_OTHER>();
    await eachOf([...new Set(paths)], async (path) => void out.set(path, await this.side(path, Object.hasOwn(files, path) ? files[path] : undefined)));
    return out;
  }
}

const shaOf = (side: SessionTreeEntry | null | typeof LOCAL_OTHER | undefined): LocalSide => (side === undefined || side === null ? null : side === LOCAL_OTHER ? LOCAL_OTHER : side[0]);

// ─── the archive ─────────────────────────────────────────────────────────────

/**
 * The regular files of a `tar.gz` the API built: ustar headers, a pax `path`
 * record for a long or non-ASCII path. Any other entry is an error. One file
 * is in memory at a time.
 */
export async function* readTreeArchive(gz: AsyncIterable<Uint8Array>, maxFileBytes = 256 * 1024 * 1024): AsyncGenerator<{ path: string; bytes: Buffer }> {
  const gunzip = createGunzip();
  let failed: unknown;
  const pump = (async () => {
    let bytes = 0;
    for await (const chunk of gz) {
      bytes += chunk.byteLength;
      if (bytes > SESSION_TREE_MAX_ARCHIVE_BYTES) throw new Error(`the tree archive is over ${SESSION_TREE_MAX_ARCHIVE_BYTES} bytes`);
      if (!gunzip.write(chunk)) await new Promise<void>((resolve, reject) => {
        gunzip.once('drain', resolve);
        gunzip.once('close', () => reject(new Error('the tree archive reader stopped')));
      });
    }
    gunzip.end();
  })().catch((error) => {
    failed = error;
    gunzip.destroy(error as Error);
  });
  let have: Buffer[] = [];
  let held = 0;
  const source = gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  /** The next `size` bytes; null at the end of the archive. */
  const take = async (size: number): Promise<Buffer | null> => {
    while (held < size) {
      const next = await source.next();
      if (next.done) {
        if (held === 0) return null;
        throw new Error('the tree archive ends inside an entry');
      }
      have.push(next.value);
      held += next.value.length;
    }
    const all = have.length === 1 ? have[0]! : Buffer.concat(have);
    have = all.length > size ? [all.subarray(size)] : [];
    held = all.length - size;
    return all.subarray(0, size);
  };
  try {
    let named: string | null = null;
    for (;;) {
      const header = await take(512);
      if (!header || header.every((byte) => byte === 0)) break;
      const size = Number.parseInt(header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim() || '0', 8);
      if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) throw new Error('the tree archive holds an entry with no valid size');
      const type = String.fromCharCode(header[156]!);
      const body = size ? await take(size + ((512 - (size % 512)) % 512)) : Buffer.alloc(0);
      if (!body) throw new Error('the tree archive ends inside an entry');
      const bytes = body.subarray(0, size);
      if (type === 'x') {
        named = /^\d+ path=([\s\S]*)\n$/.exec(bytes.toString('utf8'))?.[1] ?? null;
        continue;
      }
      if (type !== '0') throw new Error(`the tree archive holds an entry of type ${JSON.stringify(type)}`);
      yield { path: named ?? header.toString('utf8', 0, 100).replace(/\0.*$/, ''), bytes };
      named = null;
    }
  } catch (error) {
    throw failed ?? error;
  } finally {
    gunzip.destroy();
    void pump;
  }
  if (failed) throw failed;
}

// ─── the sync ────────────────────────────────────────────────────────────────

/** How a sync asks the API: the box's own session credential on both calls. */
export interface SessionTreeSource {
  /** `POST …/config-tree`. Null: no tree for this session (the flag is off, an API without the route). */
  ask(request: SessionTreeRequest): Promise<SessionTreeAnswer | null>;
  /** The bytes at an answer's `archive`. */
  archive(url: string): Promise<AsyncIterable<Uint8Array>>;
}

export interface SessionTreeSync {
  version: string;
  written: string[];
  removed: string[];
  /** Files the box changed that also moved in the workspace. */
  behind: string[];
  /** Files on the server at names no box writes. */
  refused: string[];
}

export interface SessionTreeTarget {
  dir: string;
  workspaceId: string;
  sessionId: string;
}

/** The most answers one sync takes: an older whole tree, the changes since, and two more saves meanwhile. */
const MAX_ROUNDS = 4;

/**
 * Bring the tree under `target.dir` to the workspace's current version. Null:
 * no tree for this session, or another process holds the lock for longer than
 * `waitMs`. The caller holds no lock.
 */
export async function syncSessionTree(target: SessionTreeTarget, source: SessionTreeSource, waitMs = 0): Promise<SessionTreeSync | null> {
  return (await withSessionTreeLock(target.dir, waitMs, () => syncLocked(target, source)))?.value ?? null;
}

export async function syncLocked(target: SessionTreeTarget, source: SessionTreeSource): Promise<SessionTreeSync | null> {
  const done: SessionTreeSync = { version: '', written: [], removed: [], behind: [], refused: [] };
  let state = await readSessionTreeState(target.dir);
  if (state && state.workspace_id !== target.workspaceId) state = null;
  // A first layout never goes into a git clone: its files are the clone's.
  if (!state && (await lstat(join(target.dir, '.git')).then(() => true, () => false))) return null;
  // Files a dead sync was writing: the lock is this one's, so no other process uses them.
  const meta = join(target.dir, SESSION_TREE_META_DIR);
  for (const name of await readdir(meta).catch(() => [])) if (/^in-\d+-\d+$/.test(name)) await rm(join(meta, name), { force: true });
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const settled: { state: SessionTreeState | null; whole: boolean } = state ? await settle(target, state) : { state: null, whole: true };
    state = settled.state;
    const answer = await source.ask(state && !settled.whole ? { since: state.version, view: state.view } : {});
    if (!answer) return round === 0 ? null : { ...done, behind: behindOf(state) };
    done.version = answer.version;
    if (answer.status === 'current') return { ...done, behind: behindOf(state) };
    if (answer.status === 'changes' && (!state || settled.whole)) throw new Error('the API answered changes to a request for the whole tree');
    state = await apply(target, state, answer, source, done);
    if (answer.complete) break;
  }
  return { ...done, behind: behindOf(state) };
}

const behindOf = (state: SessionTreeState | null) => Object.keys(state?.behind ?? {}).sort();

/**
 * The state as the last sync should have left it: files a dead sync wrote are
 * the tree's. `whole`: the changes since its version are not enough, because
 * a sync died, the state came from another session, or a file that was behind
 * is no longer edited.
 */
async function settle(target: SessionTreeTarget, state: SessionTreeState): Promise<{ state: SessionTreeState; whole: boolean }> {
  const next: SessionTreeState = { ...state, session_id: target.sessionId, files: { ...state.files }, behind: { ...state.behind } };
  const pending = state.pending ?? {};
  delete next.pending;
  const sides = await new Disk(target.dir).sides([...Object.keys(pending), ...Object.keys(next.behind)], next.files);
  for (const [path, sha] of Object.entries(pending)) {
    const side = sides.get(path);
    if (Array.isArray(side) && side[0] === sha) next.files[path] = side;
  }
  const free = Object.keys(next.behind).some((path) => shaOf(sides.get(path)) === (Object.hasOwn(next.files, path) ? next.files[path]![0] : null));
  return { state: next, whole: state.pending !== undefined || state.session_id !== target.sessionId || free };
}

async function apply(target: SessionTreeTarget, state: SessionTreeState | null, answer: Exclude<SessionTreeAnswer, { status: 'current' }>, source: SessionTreeSource, done: SessionTreeSync): Promise<SessionTreeState> {
  const { dir } = target;
  const disk = new Disk(dir);
  const held = state?.files ?? {};
  const files = answer.files.filter(([path]) => {
    if (!treePathRefused(path)) return true;
    done.refused.push(path);
    return false;
  });
  const removed = answer.status === 'changes' ? answer.removed.filter((path) => !treePathRefused(path)) : [];
  const sides = await disk.sides([...files.map(([path]) => path), ...removed, ...(answer.status === 'full' ? Object.keys(held) : [])], held);
  const plan = planSessionTree(state, answer.status === 'full' ? { status: 'full', files } : { status: 'changes', files, removed }, (path) => shaOf(sides.get(path)));

  const next: SessionTreeState = {
    format: 1,
    workspace_id: target.workspaceId,
    session_id: target.sessionId,
    version: answer.version,
    view: answer.view,
    files: { ...held },
    behind: plan.behind,
  };
  for (const [path] of plan.adopt) next.files[path] = sides.get(path) as SessionTreeEntry;
  for (const path of plan.forget) delete next.files[path];

  if (plan.write.length || plan.remove.length) {
    await writeSessionTreeState(dir, {
      ...next,
      version: state?.version ?? answer.version,
      // No view: until the last write lands, the tree is asked for whole.
      view: '',
      behind: state?.behind ?? {},
      pending: Object.fromEntries(plan.write.map(([path, , sha]) => [path, sha])),
    });
  }
  /** The box's file at `path` is still as the plan saw it. */
  const still = async (path: string) => {
    const now = await new Disk(dir).side(path, sides.get(path) === null || sides.get(path) === LOCAL_OTHER ? undefined : (sides.get(path) as SessionTreeEntry));
    return shaOf(now) === shaOf(sides.get(path));
  };
  for (const path of plan.remove) {
    if (!(await still(path))) {
      next.behind[path] = null;
      continue;
    }
    await unlink(disk.full(path)).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));
    delete next.files[path];
    done.removed.push(path);
    await dropEmptyFolders(dir, path);
  }
  if (plan.write.length) {
    const wanted = new Map(plan.write.map((file) => [file[0], file]));
    for await (const { path, bytes } of readTreeArchive(await source.archive(answer.archive))) {
      const file = wanted.get(path);
      if (!file) continue;
      wanted.delete(path);
      if (createHash('sha256').update(bytes).digest('hex') !== file[2]) throw new Error(`the tree archive holds other bytes for ${path} than the answer names`);
      const entry = (await still(path)) ? await writeTreeFile(dir, file, bytes) : null;
      if (entry) {
        next.files[path] = entry;
        done.written.push(path);
      } else {
        next.behind[path] = file[2];
      }
    }
    if (wanted.size) throw new Error(`the tree archive lacks ${wanted.size} file(s) the answer names, such as ${[...wanted.keys()][0]}`);
  }
  await writeSessionTreeState(dir, next);
  return next;
}

/** Write one file of the tree. Null: a folder or a link the box made stands in its way. */
export async function writeTreeFile(dir: string, [path, mode]: SessionTreeFile, bytes: Uint8Array): Promise<SessionTreeEntry | null> {
  const disk = new Disk(dir);
  const full = disk.full(path);
  if (!(await disk.reachable(path))) return null;
  try {
    await mkdir(dirname(full), { recursive: true });
    await replaceFile(dir, full, bytes, mode === '100755' ? 0o755 : 0o644);
  } catch (error) {
    if (['EISDIR', 'ENOTDIR', 'EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
  const entry = await lstat(full);
  return [createHash('sha256').update(bytes).digest('hex'), entry.size, entry.mtimeMs];
}

async function dropEmptyFolders(dir: string, path: string): Promise<void> {
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) {
    if (!(await rmdir(join(dir, ...path.slice(0, at).split('/'))).then(() => true, () => false))) return;
  }
}

/**
 * Take the unedited files of another session's tree away. `/workspace` can
 * start as a copy of another session's (a fork, the workspace cache), whose
 * agent may read more than this one. Run before this session's agent starts.
 * Files the other session changed or made stay: the copy is of its work. The
 * next sync lays this session's own tree out around them. True: there was one.
 */
export async function dropForeignSessionTree(target: SessionTreeTarget): Promise<boolean> {
  const state = await readSessionTreeState(target.dir);
  if (!state || (state.session_id === target.sessionId && state.workspace_id === target.workspaceId)) return false;
  const files = { ...state.files };
  for (const [path, sha] of Object.entries(state.pending ?? {})) files[path] = [sha, -1, -1];
  const disk = new Disk(target.dir);
  const kept: Record<string, SessionTreeEntry> = {};
  await eachOf(Object.keys(files), async (path) => {
    const side = await disk.side(path, files[path]);
    if (shaOf(side) === files[path]![0]) await unlink(disk.full(path));
    else if (Object.hasOwn(state.files, path)) kept[path] = files[path]!;
  });
  for (const path of Object.keys(files)) if (!Object.hasOwn(kept, path)) await dropEmptyFolders(target.dir, path);
  await writeSessionTreeState(target.dir, { ...state, workspace_id: target.workspaceId, session_id: target.sessionId, view: '', behind: {}, files: state.workspace_id === target.workspaceId ? kept : {}, pending: undefined });
  return true;
}

// ─── what the box changed ────────────────────────────────────────────────────

/** Names no save ever takes, whatever `.gitignore` says; the last one that matches wins, as in git. */
const NEVER_SAVED = ['node_modules', '/memory', '/.kortix/*', '!/.kortix/opencode', '*.mine'];

/**
 * The files of the box that are no part of the state and that `.gitignore`
 * does not ignore, by git's own rules (`git ls-files --others` with an empty
 * repository of its own, never the box's git config). A nested git clone is
 * left out whole. Files the state holds are the tree's also when a
 * `.gitignore` names them, as a file git tracks is.
 */
async function untrackedFiles(dir: string): Promise<string[]> {
  const scratch = await mkdtemp(join(tmpdir(), 'kortix-tree-'));
  try {
    const gitDir = join(scratch, 'git');
    const env = { PATH: process.env.PATH ?? '', HOME: scratch, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    await git(['init', '-q', '--bare', gitDir], env);
    const out = await git(['--git-dir', gitDir, '--work-tree', dir, '-c', 'core.excludesFile=/dev/null', '-c', 'core.bare=false', 'ls-files', '--others', '-z', ...NEVER_SAVED.flatMap((pattern) => ['-x', pattern]), '--exclude-standard'], env, dir);
    return out.split('\0').filter((path) => path && !path.endsWith('/'));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function git(args: string[], env: Record<string, string>, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => (err = (err + chunk.toString()).slice(-2_000)));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`git ${args[0]} failed: ${err.trim()}`))));
  });
}

/** What the box changed since the tree's state. A new file is named, never read. */
export async function readSessionTreeEdits(dir: string, state: SessionTreeState): Promise<SessionTreeEdits> {
  const disk = new Disk(dir);
  const [untracked, sides] = await Promise.all([untrackedFiles(dir), disk.sides(Object.keys(state.files), state.files)]);
  const local = new Map<string, string>();
  // A folder or a link where the tree had a file is a file that is gone.
  for (const [path, side] of sides) if (Array.isArray(side)) local.set(path, side[0]);
  await eachOf(
    untracked.filter((path) => !local.has(path) && !Object.hasOwn(state.files, path) && !treePathRefused(path)),
    async (path) => {
      if (await lstat(disk.full(path)).then((entry) => entry.isFile(), () => false)) local.set(path, '');
    },
  );
  return sessionTreeEdits(state, local);
}

/** The state entry of the file at `path` now, for a caller that saved it; null when it is no plain file. */
export async function treeEntryNow(dir: string, path: string): Promise<SessionTreeEntry | null> {
  const side = await new Disk(dir).side(path);
  return Array.isArray(side) ? side : null;
}
