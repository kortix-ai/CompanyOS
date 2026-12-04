/**
 * Integration test (real Postgres, the real app over HTTP, Platinum faked at
 * `fetch`, `git http-backend` as the git proxy's upstream): a workspace
 * served from its config volume (flag `config_volume` on and a volume head)
 * refuses a push through the git proxy that changes a config path on ANY
 * ref, the default branch and session branches alike, with
 * `served_from_config_volume` and the command to use instead
 * (`kortix config push`) in the push report. A push that changes only paths
 * that are not config lands. A push with one refused ref moves no ref.
 *
 * It fails closed: a push the proxy cannot check (over the size it reads, or
 * a pack it cannot read) is refused with its own reason. With the flag off,
 * or the flag on and no volume head, every push reaches git as before. The
 * commit writer and the merge have their own files:
 * `integration-config-volume-write-refusal.test.ts` and
 * `integration-config-volume-merge-refusal.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { projects } from '@kortix/db';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { MANIFEST, SERVED, git, writeRefusalFixtures } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { app } = await import('../index');
const { db } = await import('../shared/db');
const { resetConfigSourceWarnings } = await import('../projects/config-source');

const fake = fakePlatinum();
// Points the API's mirror cache into a temporary directory for the whole file.
const cache = createLocalGitUpstream('config-volume-push-refusal');
let gitServer: ReturnType<typeof Bun.serve>;
let apiServer: ReturnType<typeof Bun.serve>;
const { root, tipOf, fileAt, workspace, remove } = writeRefusalFixtures(fake, {
  prefix: 'kortix-cv-push-refusal-',
  httpUpstream: (label) => `http://127.0.0.1:${gitServer.port}/${label}.git`,
});

/**
 * `git http-backend` behind a local HTTP server: the git proxy's upstream for
 * a push, and the mirror's remote for the push check. Serves every bare
 * repository under `root`.
 */
function startGitServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? new Uint8Array(await req.arrayBuffer()) : null;
      const proc = Bun.spawn(['git', 'http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: decodeURIComponent(url.pathname),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get('content-type') ?? '',
          ...(body ? { CONTENT_LENGTH: String(body.length) } : {}),
          HTTP_CONTENT_ENCODING: req.headers.get('content-encoding') ?? '',
          GIT_PROTOCOL: req.headers.get('git-protocol') ?? '',
          // http-backend takes a push only from an authenticated user.
          REMOTE_USER: 'synthetic',
          REMOTE_ADDR: '127.0.0.1',
        },
        stdin: body ? new Blob([body]) : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = Buffer.from(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      const end = out.indexOf('\r\n\r\n');
      const headers = new Headers();
      let status = 200;
      for (const line of out.subarray(0, end).toString('latin1').split('\r\n')) {
        const at = line.indexOf(':');
        const name = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else if (name) headers.set(name, value);
      }
      return new Response(out.subarray(end + 4), { status, headers });
    },
  });
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-push-refusal');
  fake.install();
  gitServer = startGitServer();
  apiServer = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
});
afterAll(() => {
  apiServer?.stop(true);
  gitServer?.stop(true);
  fake.uninstall();
  cache.remove();
  remove();
});


/** The command a refusal names: config changes go to the config volume through it. */
const CONFIG_PUSH = '"kortix config push"';

describe('the git proxy: a push through POST /v1/git/:project/git-receive-pack', () => {
  /**
   * A clone of `w`'s repository at `from`, with one commit per entry of
   * `commits` (each writes its paths). The manifest stays valid YAML: the
   * push gate refuses one that is not.
   */
  function checkout(w: Workspace, commits: string[][], from = 'main'): string {
    const work = mkdtempSync(join(root, `${w.label}-client-`));
    git(root, 'clone', '-q', '--branch', from, w.bare, work);
    for (const paths of commits) {
      for (const path of paths) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), path === 'kortix.yaml' ? `${MANIFEST}# synthetic ${work}\n` : `synthetic ${path}\n`);
      }
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', `synthetic ${paths.join(' ')}`);
    }
    return work;
  }

  /** `git push <refspecs…>` from `work` through the proxy, as `w`'s owner. Async: the API serves the push from this process. */
  async function gitPush(w: Workspace, work: string, ...refspecs: string[]): Promise<{ ok: boolean; output: string }> {
    const remote = `http://x-access-token:${w.token}@127.0.0.1:${apiServer.port}/v1/git/${w.projectId}.git`;
    const proc = Bun.spawn(['git', 'push', remote, ...refspecs], {
      cwd: work,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, output: `${stdout}${stderr}` };
  }

  /** One commit that writes `path`, pushed to `ref` from a clone of `from`. */
  const push = (w: Workspace, path: string, ref: string, from = 'main') => gitPush(w, checkout(w, [[path]], from), `HEAD:${ref}`);

  const hasBranch = (w: Workspace, branch: string) => git(root, '--git-dir', w.bare, 'branch', '--list', branch) !== '';

  test(`flag on: a push of main that changes kortix.yaml is refused (${SERVED}, names ${CONFIG_PUSH}); a content-only push of main lands`, async () => {
    const w = await workspace('on', { over: 'http' });
    const before = tipOf(w.bare);
    const refused = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(`[remote rejected] HEAD -> main (${SERVED}`);
    expect(refused.output).toContain(CONFIG_PUSH);
    expect(refused.output).toContain('(refused: kortix.yaml)');
    expect(tipOf(w.bare)).toBe(before);

    const plain = await push(w, 'notes/plain.txt', 'refs/heads/main');
    expect(plain).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'notes/plain.txt')).toBe('synthetic notes/plain.txt');
  });

  test('flag on: a push that creates a session branch with a kortix.yaml change is refused; a content-only one lands', async () => {
    const w = await workspace('on', { over: 'http' });
    const refused = await push(w, 'kortix.yaml', 'refs/heads/session-synthetic');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(`[remote rejected] HEAD -> session-synthetic (${SERVED}`);
    expect(refused.output).toContain(CONFIG_PUSH);
    expect(refused.output).toContain('(refused: kortix.yaml)');
    expect(hasBranch(w, 'session-synthetic')).toBe(false);

    const plain = await push(w, 'notes/plain.txt', 'refs/heads/session-synthetic');
    expect(plain).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'notes/plain.txt', 'session-synthetic')).toBe('synthetic notes/plain.txt');
  });

  test('flag on: a push that moves an existing session branch is refused for a config path (a skill too), and lands for content', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-existing': { 'notes/seed.txt': 'seed\n' } } });
    const before = tipOf(w.bare, 'session-existing');
    const refused = await gitPush(w, checkout(w, [['kortix.yaml', 'skills/synthetic/SKILL.md', 'notes/b.txt']], 'session-existing'), 'HEAD:refs/heads/session-existing');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(SERVED);
    expect(refused.output).toMatch(/\(refused: (kortix\.yaml, skills\/synthetic\/SKILL\.md|skills\/synthetic\/SKILL\.md, kortix\.yaml)\)/);
    expect(tipOf(w.bare, 'session-existing')).toBe(before);

    const plain = await push(w, 'notes/b.txt', 'refs/heads/session-existing', 'session-existing');
    expect(plain).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'notes/b.txt', 'session-existing')).toBe('synthetic notes/b.txt');
    // Only the content push moved the branch: it still holds the seed's kortix.yaml.
    expect(fileAt(w.bare, 'kortix.yaml', 'session-existing')).toBe(MANIFEST.trimEnd());
  });

  test('flag on: a push of two refs where one changes config is refused whole: no ref moves', async () => {
    const w = await workspace('on', { over: 'http' });
    const before = tipOf(w.bare);
    // HEAD~1 changes only content; HEAD adds a kortix.yaml change on top.
    const work = checkout(w, [['notes/mixed.txt'], ['kortix.yaml']]);
    const mixed = await gitPush(w, work, 'HEAD~1:refs/heads/main', 'HEAD:refs/heads/session-mixed');
    expect(mixed.ok).toBe(false);
    expect(mixed.output).toContain(`[remote rejected] HEAD -> session-mixed (${SERVED}`);
    expect(mixed.output).toContain('[remote rejected] HEAD~1 -> main (not pushed: another ref of this push was refused)');
    expect(tipOf(w.bare)).toBe(before);
    expect(hasBranch(w, 'session-mixed')).toBe(false);
  });

  /**
   * Moves `w`'s main straight in its bare repository (not through the proxy),
   * as the git export of the config volume does: one commit that writes
   * `path` with `content`.
   */
  function moveMain(w: Workspace, path: string, content: string): void {
    const work = mkdtempSync(join(root, `${w.label}-export-`));
    git(root, 'clone', '-q', '--branch', 'main', w.bare, work);
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `export ${path}`);
    git(work, 'push', '-q', 'origin', 'main');
  }

  /** A clone of `branch` with the current main brought in by `how` (rebase or merge), then `own` paths committed on top. */
  function withMain(w: Workspace, branch: string, how: 'rebase' | 'merge', own: string[] = []): string {
    const work = checkout(w, [], branch);
    git(work, how, '-q', ...(how === 'merge' ? ['--no-edit'] : []), 'origin/main');
    if (own.length > 0) {
      for (const path of own) {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), `synthetic own ${path}\n`);
      }
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', 'own change');
    }
    return work;
  }

  const EXPORTED = `${MANIFEST}# exported version 2\n`;

  test('flag on: a session branch rebased onto a main that moved with a config change is forwarded', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-rebase': { 'notes/r.txt': 'r\n' } } });
    moveMain(w, 'kortix.yaml', EXPORTED);
    const pushed = await gitPush(w, withMain(w, 'session-rebase', 'rebase'), '+HEAD:refs/heads/session-rebase');
    expect(pushed).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml', 'session-rebase')).toBe(EXPORTED.trimEnd());
    expect(fileAt(w.bare, 'notes/r.txt', 'session-rebase')).toBe('r');
  });

  test('flag on: a session branch that merges a main that moved with a config change is forwarded', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-merge': { 'notes/m.txt': 'm\n' } } });
    moveMain(w, 'kortix.yaml', EXPORTED);
    const pushed = await gitPush(w, withMain(w, 'session-merge', 'merge'), 'HEAD:refs/heads/session-merge');
    expect(pushed).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml', 'session-merge')).toBe(EXPORTED.trimEnd());
  });

  test('flag on: the rebased session branch with its own config edit is refused, naming only its own path', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-own': { 'notes/o.txt': 'o\n' } } });
    moveMain(w, 'kortix.yaml', EXPORTED);
    const before = tipOf(w.bare, 'session-own');
    const pushed = await gitPush(w, withMain(w, 'session-own', 'rebase', ['skills/own/SKILL.md']), '+HEAD:refs/heads/session-own');
    expect(pushed.ok).toBe(false);
    expect(pushed.output).toContain(`${SERVED}: this workspace keeps its config on its config volume; change config with ${CONFIG_PUSH} (refused: skills/own/SKILL.md)`);
    expect(tipOf(w.bare, 'session-own')).toBe(before);
  });

  /**
   * Documented behavior when main moves AGAIN after the rebase and before the
   * push: the branch is refused for a config path it changed whose copy now
   * differs from the current main (here kortix.yaml, at the older exported
   * version); rebasing onto the current main clears it. A later main change
   * to another config path, which the push does not change, refuses nothing.
   */
  test('flag on: a rebased session branch pushed after main moved again with the same config path is refused for that path', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-stale': { 'notes/s.txt': 's\n' } } });
    moveMain(w, 'kortix.yaml', EXPORTED);
    const work = withMain(w, 'session-stale', 'rebase');
    moveMain(w, 'kortix.yaml', `${MANIFEST}# exported version 3\n`);
    const before = tipOf(w.bare, 'session-stale');
    const refused = await gitPush(w, work, '+HEAD:refs/heads/session-stale');
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain(`${CONFIG_PUSH} (refused: kortix.yaml)`);
    expect(tipOf(w.bare, 'session-stale')).toBe(before);

    // Rebased onto the current main, the same branch lands.
    const again = await gitPush(w, withMain(w, 'session-stale', 'rebase'), '+HEAD:refs/heads/session-stale');
    expect(again).toMatchObject({ ok: true });
  });

  test('flag on: a rebased session branch pushed after main moved again with another config path is forwarded', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-later': { 'notes/l.txt': 'l\n' } } });
    moveMain(w, 'kortix.yaml', EXPORTED);
    const work = withMain(w, 'session-later', 'rebase');
    moveMain(w, 'agents/later.md', 'later\n');
    const pushed = await gitPush(w, work, '+HEAD:refs/heads/session-later');
    expect(pushed).toMatchObject({ ok: true });
  });

  test('flag on: a push that only deletes a branch is forwarded', async () => {
    const w = await workspace('on', { over: 'http', branches: { 'session-gone': { 'kortix.yaml': `${MANIFEST}# gone\n` } } });
    const work = checkout(w, []);
    const deleted = await gitPush(w, work, ':refs/heads/session-gone');
    expect(deleted).toMatchObject({ ok: true });
    expect(hasBranch(w, 'session-gone')).toBe(false);
  });

  test('flag off: a push of main and of a session branch that change kortix.yaml land', async () => {
    const w = await workspace('off', { over: 'http' });
    const landed = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(landed).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml')).toContain('# synthetic');
    const branch = await push(w, 'kortix.yaml', 'refs/heads/session-synthetic');
    expect(branch).toMatchObject({ ok: true });
  });

  test('flag on and no volume head (git serves it): a push of main and of a session branch that change kortix.yaml land', async () => {
    const w = await workspace('off', { over: 'http' });
    await db.update(projects).set({ metadata: { experimental: { config_volume: true } } }).where(eq(projects.projectId, w.projectId));
    resetConfigSourceWarnings();
    const landed = await push(w, 'kortix.yaml', 'refs/heads/main');
    expect(landed).toMatchObject({ ok: true });
    const branch = await push(w, 'kortix.yaml', 'refs/heads/session-synthetic');
    expect(branch).toMatchObject({ ok: true });
    expect(fileAt(w.bare, 'kortix.yaml', 'session-synthetic')).toContain('# synthetic');
  });

  /**
   * A receive-pack request that creates `ref` (or moves main from its tip)
   * with `pack` after the commands, sent to the app. The report-status text
   * of the answer.
   */
  async function rawPush(w: Workspace, ref: string, pack: Uint8Array): Promise<{ status: number; report: string }> {
    const old = ref === 'refs/heads/main' ? tipOf(w.bare) : '0'.repeat(40);
    const command = `${old} ${'1'.repeat(40)} ${ref}\0report-status\n`;
    const commands = `${(command.length + 4).toString(16).padStart(4, '0')}${command}0000`;
    const res = await app.request(`/v1/git/${w.projectId}.git/git-receive-pack`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: Buffer.concat([Buffer.from(commands, 'latin1'), pack]),
    });
    return { status: res.status, report: await res.text() };
  }

  /** A pack that names one object and holds none: it does not index, so the proxy cannot read the paths a push changes. */
  const UNREADABLE_PACK = Buffer.from([...Buffer.from('PACK'), 0, 0, 0, 2, 0, 0, 0, 1]);

  test(`flag on: a push the proxy cannot read (its pack does not index) is refused (${SERVED}); flag off forwards it to git`, async () => {
    const on = await workspace('on', { over: 'http' });
    const before = tipOf(on.bare);
    for (const ref of ['refs/heads/main', 'refs/heads/session-unreadable']) {
      const refused = await rawPush(on, ref, UNREADABLE_PACK);
      expect(refused.status).toBe(200);
      expect(refused.report).toContain(`ng ${ref} ${SERVED}`);
      expect(refused.report).toContain('could not read this push');
      expect(refused.report).toContain(CONFIG_PUSH);
    }
    expect(tipOf(on.bare)).toBe(before);
    expect(hasBranch(on, 'session-unreadable')).toBe(false);

    // The same push with the flag off reaches git, which refuses the pack itself.
    const off = await workspace('off', { over: 'http' });
    const offBefore = tipOf(off.bare);
    const forwarded = await rawPush(off, 'refs/heads/main', UNREADABLE_PACK);
    expect(forwarded.report).not.toContain(SERVED);
    expect(forwarded.report).toContain('ng refs/heads/main');
    expect(tipOf(off.bare)).toBe(offBefore);
  });

  test(`flag on: a session-branch push over the size the proxy reads is refused with its own reason (${SERVED})`, async () => {
    const w = await workspace('on', { over: 'http' });
    // 33 MiB: more than MAX_CHECKED_PUSH_BYTES (32 MiB).
    const big = Buffer.concat([Buffer.from('PACK'), Buffer.alloc(33 * 1024 * 1024)]);
    const refused = await rawPush(w, 'refs/heads/session-big', big);
    expect(refused.status).toBe(200);
    expect(refused.report).toContain(`ng refs/heads/session-big ${SERVED}`);
    expect(refused.report).toContain('over the 32 MiB');
    expect(refused.report).toContain(CONFIG_PUSH);
    expect(hasBranch(w, 'session-big')).toBe(false);
  });
});
