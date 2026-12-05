// The push gate's manifest check, over real git: a bare upstream on disk, the
// API mirror of it, and thin packs built by `git pack-objects` the way
// `git push` builds them.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { createLocalGitUpstream } from '../../__tests__/helpers/local-git-upstream';
import { MAX_WALK_ENTRY_BYTES, MAX_WALK_ENTRY_INPUT_BYTES, refDeltaBases } from './pack-ref-deltas';
import { MAX_GIT_OUTPUT_BYTES, MAX_MANIFEST_BYTES, pushedChangedPaths, pushedManifestRefusal, pushedManifestSyntaxError } from './push-manifest-check';

const GOOD = 'default_agent: kortix\nagents:\n  kortix:\n    prompt: You do the work.\napps:\n  site:\n    always_on: true\n';
const BIG = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n');

const upstream = createLocalGitUpstream('push-manifest-check', { 'kortix.yaml': GOOD, 'big.txt': BIG });
afterAll(() => upstream.remove());

const work = join(upstream.repoUrl, '..', 'work');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work }).toString().trim();
const project = {
  projectId: crypto.randomUUID(),
  repoUrl: upstream.repoUrl,
  defaultBranch: 'main',
  manifestPath: 'kortix.yaml',
  gitAuthToken: null,
};

/** Commit `files` on top of the upstream's main and return the push it makes: old, new, and the thin pack. */
function commit(files: Record<string, string>) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git('commit', '-q', '-am', 'change');
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], {
    cwd: work,
    input: `${newSha}\n^${oldSha}\n`,
  });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack), oldSha };
}

/** Add `path`, a file main does not hold, on top of the upstream's main and return the push it makes. */
function add(path: string, content: string) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  writeFileSync(join(work, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', `add ${path}`);
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], { cwd: work, input: `${newSha}\n^${oldSha}\n` });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack) };
}

describe('refDeltaBases', () => {
  test('names the old file version a thin pack deltas against', () => {
    const { pack, oldSha } = commit({ 'big.txt': `${BIG}\nline 2000` });
    expect(refDeltaBases(pack)).toContain(git('rev-parse', `${oldSha}:big.txt`));
  });

  test('is null for bytes that are not a pack', () => {
    expect(refDeltaBases(new TextEncoder().encode('not a pack at all'))).toBeNull();
  });
});

describe('pushedManifestSyntaxError', () => {
  test('a duplicate key in the pushed kortix.yaml is the error, with its line and column', async () => {
    const { update, pack } = commit({
      'kortix.yaml': `${GOOD}  site:\n    always_on: false\n`,
      'big.txt': `${BIG}\nline 2000`,
    });
    const error = await pushedManifestSyntaxError(project, update, pack);
    expect(error).toEqual({ path: 'kortix.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
    expect(pushedManifestRefusal(error!)).toBe(
      'kortix.yaml:8:3 is not valid YAML (Map keys must be unique at line 8, column 3). Fix it, check with `kortix validate`, and push again',
    );
  });

  test('a valid kortix.yaml passes', async () => {
    const { update, pack } = commit({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toBeNull();
  });

  test('a push that does not change kortix.yaml passes', async () => {
    const { update, pack } = commit({ 'big.txt': `${BIG}\nline 2001` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toBeNull();
  });

  test('a manifest path git quotes (a non-ASCII byte) is read: a duplicate key there is the error', async () => {
    const { update, pack } = add('kortix-ü.yaml', `${GOOD}  site:\n    always_on: false\n`);
    const error = await pushedManifestSyntaxError({ ...project, manifestPath: 'kortix-ü.yaml' }, update, pack);
    expect(error).toEqual({ path: 'kortix-ü.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
  });

  test('a manifest path git would read as a pathspec (`:(top)kortix.yaml`) is read as named, never as the root kortix.yaml', async () => {
    // `manifest_path` is any string the project create route accepts; the root kortix.yaml stays valid.
    const { update, pack } = add(':(top)kortix.yaml', `${GOOD}  site:\n    always_on: false\n`);
    const error = await pushedManifestSyntaxError({ ...project, manifestPath: ':(top)kortix.yaml' }, update, pack);
    expect(error).toEqual({ path: ':(top)kortix.yaml', message: 'Map keys must be unique at line 8, column 3', line: 8, column: 3 });
  });

  test('a pack the check cannot read passes: the gate never blocks on its own failure', async () => {
    const { update } = commit({ 'kortix.yaml': 'a: 1\na: 2\n' });
    expect(await pushedManifestSyntaxError(project, update, new TextEncoder().encode('PACKgarbage'))).toBeNull();
  });
});

/** Write `files` (new or changed) on top of the upstream's main, commit them, and return the push it makes. */
function pushOf(files: Record<string, string | Uint8Array>) {
  git('reset', '-q', '--hard', 'main');
  const oldSha = git('rev-parse', 'HEAD');
  for (const [path, content] of Object.entries(files)) writeFileSync(join(work, path), content);
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  const newSha = git('rev-parse', 'HEAD');
  const pack = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], {
    cwd: work,
    input: `${newSha}\n^${oldSha}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  git('reset', '-q', '--hard', oldSha);
  return { update: { oldSha, newSha }, pack: new Uint8Array(pack) };
}

describe('the git work of a push check', () => {
  // A `git` first on PATH: it logs the arguments of each git process it starts.
  // KORTIX_TEST_GIT=sleep: `index-pack` writes its pid and sleeps.
  // KORTIX_TEST_GIT=flood: `cat-file blob` and `diff-tree` write their pid, then
  // a duplicate key and comments past MAX_GIT_OUTPUT_BYTES, then sleep.
  const stub = mkdtempSync(join(tmpdir(), 'push-check-git-'));
  const calls = join(stub, 'calls');
  const pidFile = join(stub, 'git.pid');
  const realGit = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  writeFileSync(
    join(stub, 'git'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n` +
      `case "$KORTIX_TEST_GIT $1 $2" in\n` +
      `  'sleep index-pack '*) echo $$ > '${pidFile}'; exec sleep 30 ;;\n` +
      `  'flood cat-file blob' | 'flood diff-tree '*) echo $$ > '${pidFile}'; exec perl -e '$| = 1; print "a: 1\\na: 2\\n", "#" x ${MAX_GIT_OUTPUT_BYTES}; sleep 30' ;;\n` +
      `esac\n` +
      `exec '${realGit}' "$@"\n`,
  );
  chmodSync(join(stub, 'git'), 0o755);
  const realPath = process.env.PATH;
  const realSetTimeout = globalThis.setTimeout;
  let deadline: { mockRestore(): void } | undefined;

  const gitCalls = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []);
  const ran = (command: string) => gitCalls().some((call) => call.startsWith(command));
  const childPid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || null : null);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  async function waitFor(ready: () => boolean, ms: number): Promise<boolean> {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => realSetTimeout(resolve, 10))) {
      if (ready()) return true;
    }
    return ready();
  }
  /** Hold the check's 15 s deadline (CHECK_TIMEOUT_MS) instead of arming it: `fire()` runs it now. */
  function holdDeadline(): { fire(): void } {
    let held: (() => void) | undefined;
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== 15_000) return realSetTimeout(run, ms, ...args);
      held = run;
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    deadline = spy;
    return { fire: () => held?.() };
  }

  beforeEach(() => {
    process.env.PATH = `${stub}:${realPath}`;
  });

  afterEach(() => {
    process.env.PATH = realPath;
    delete process.env.KORTIX_TEST_GIT;
    deadline?.mockRestore();
    deadline = undefined;
    // A stub child the code under test left running is this test's child: kill it by its pid.
    const pid = childPid();
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(pidFile, { force: true });
    rmSync(calls, { force: true });
  });

  afterAll(() => rmSync(stub, { recursive: true, force: true }));

  test('a push whose files pass the walk bounds is still checked: git indexes it, and both checks decide', async () => {
    const { update, pack } = pushOf({
      'kortix.yaml': `${GOOD}  site:\n    always_on: false\n`,
      // Random bytes do not compress: one file's stream passes the input bound, the other passes the entry bound.
      'stream.bin': randomBytes(MAX_WALK_ENTRY_INPUT_BYTES + 64 * 1024),
      'large.bin': randomBytes(MAX_WALK_ENTRY_BYTES + 1),
    });
    expect(await pushedManifestSyntaxError(project, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'Map keys must be unique at line 8, column 3',
      line: 8,
      column: 3,
    });
    expect((await pushedChangedPaths(project, update, pack))?.sort()).toEqual(['kortix.yaml', 'large.bin', 'stream.bin']);
    expect(ran('index-pack')).toBe(true);
  });

  test('a manifest too large to parse is refused from its size, with the parser error, and is never read', async () => {
    const { update, pack } = pushOf({ 'kortix.yaml': `a: 1\n${'#'.repeat(MAX_MANIFEST_BYTES)}\n` });
    expect(await pushedManifestSyntaxError(project, update, pack)).toEqual({
      path: 'kortix.yaml',
      message: 'the file holds more than 1,048,576 characters, the most Kortix reads',
      line: 1,
      column: 1,
    });
    expect(ran('cat-file -s')).toBe(true);
    expect(ran('cat-file blob')).toBe(false);
  });

  test('a pack past the walk cap starts no git process, and both checks answer that they cannot decide', async () => {
    const { update } = pushOf({ 'kortix.yaml': 'a: 1\na: 2\n' });
    // One blob entry that declares 100 bytes and inflates past them.
    const head = Buffer.from('PACK\0\0\0\x02\0\0\0\x01', 'latin1');
    const overCap = new Uint8Array(Buffer.concat([head, Buffer.from([0xb4, 0x06]), deflateSync(Buffer.alloc(1024 * 1024)), Buffer.alloc(20)]));
    rmSync(calls, { force: true });
    expect(await pushedManifestSyntaxError(project, update, overCap)).toBeNull();
    expect(await pushedChangedPaths(project, update, overCap)).toBeNull();
    expect(gitCalls()).toEqual([]);
  });

  for (const [name, check] of [
    ['the manifest check', (update: { oldSha: string; newSha: string }, pack: Uint8Array) => pushedManifestSyntaxError(project, update, pack)],
    ['the path check', (update: { oldSha: string; newSha: string }, pack: Uint8Array) => pushedChangedPaths(project, update, pack)],
  ] as const) {
    test(`${name} past its deadline kills the git index-pack it started, by its pid`, async () => {
      process.env.KORTIX_TEST_GIT = 'sleep';
      const { update, pack } = pushOf({ 'kortix.yaml': `${GOOD}  docs:\n    always_on: false\n` });
      const timer = holdDeadline();
      const pending = check(update, pack);
      expect(await waitFor(() => childPid() !== null, 10_000)).toBe(true);
      const pid = childPid()!;
      expect(alive(pid)).toBe(true);
      timer.fire();
      expect(await pending).toBeNull();
      expect(await waitFor(() => !alive(pid), 5_000)).toBe(true);
    });

    test(`${name}: a git read that passes the output bound is stopped by its pid, and the check cannot decide`, async () => {
      process.env.KORTIX_TEST_GIT = 'flood';
      const { update, pack } = pushOf({ 'kortix.yaml': 'a: 1\na: 2\n' });
      // No deadline ends the read here: only the bound does.
      holdDeadline();
      const answer = await Promise.race([
        check(update, pack).then((result) => (result === null ? null : 'decided')),
        new Promise((resolve) => realSetTimeout(() => resolve('still reading'), 5_000)),
      ]);
      expect(answer).toBeNull();
      const pid = childPid();
      expect(pid).not.toBeNull();
      expect(await waitFor(() => !alive(pid!), 5_000)).toBe(true);
    }, 15_000);
  }
});
