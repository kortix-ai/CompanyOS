import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderName, renderFolders, renderFolderSet } from './chat-folder';

// Style codes exist only on a TTY; the assertions read the plain text.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('folder output', () => {
  test('a name collapses its whitespace and trims its ends', () => {
    expect(folderName('  Launch \n\t plan  ')).toBe('Launch plan');
  });

  test('a write names the stored folder and its sessions; a clear says no folder', () => {
    expect(plain(renderFolderSet({ folder: 'Launch plan', sessions: 3 }))).toContain('Filed in "Launch plan". It holds 3 sessions of this chat.');
    expect(plain(renderFolderSet({ folder: 'Launch plan', sessions: 0 }))).not.toContain('holds');
    expect(plain(renderFolderSet({ folder: null, sessions: 0 }))).toContain('This session is in no folder now.');
  });

  test('a list names the session folder, then each folder with its sessions', () => {
    const out = plain(renderFolders({ folder: 'Launch plan', folders: [{ name: 'Launch plan', sessions: 2 }, { name: 'Hiring', sessions: 1 }] }));
    expect(out).toContain('This session is in "Launch plan".');
    expect(out).toMatch(/Launch plan\s+2 sessions/);
    expect(out).toMatch(/Hiring\s+1 session\b/);
    expect(out.indexOf('Launch plan  ')).toBeLessThan(out.indexOf('Hiring'));
    expect(plain(renderFolders({ folder: null, folders: [] }))).toContain('This chat has no folders yet.');
  });
});

// ── The real CLI process against a fake chat-folder API ──────────────────────

interface Req {
  method: string;
  path: string;
  auth: string;
  body: Record<string, unknown>;
}

const requests: Req[] = [];
let server: ReturnType<typeof Bun.serve>;
let home = '';

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'chat-folder-cli-')));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      const body = req.method === 'PUT' ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
      requests.push({ method: req.method, path: url.pathname, auth, body });
      if (url.pathname === '/v1/workspaces/p1/sessions/sess-1/chat-folder') {
        if (req.method === 'PUT') {
          // The chat already holds "Launch plan": another case takes its spelling.
          const name = typeof body.name === 'string' && body.name.toLowerCase() === 'launch plan' ? 'Launch plan' : (body.name as string | null);
          return Response.json({ folder: name, sessions: name === null ? 0 : 2 });
        }
        if (req.method === 'GET') return Response.json({ folder: 'Launch plan', folders: [{ name: 'Launch plan', sessions: 2 }, { name: 'Hiring', sessions: 1 }] });
      }
      if (url.pathname.includes('/chat-folder')) {
        // The API's error shape (routes/bots.ts): the text in `error`, the reason in `code`.
        return Response.json({ error: "Only the session's own token files it in a folder.", code: 'bot_forbidden' }, { status: 403 });
      }
      return Response.json({ error: 'unexpected', message: `${req.method} ${url.pathname}` }, { status: 500 });
    },
  });
});

afterAll(() => server.stop(true));

async function cli(args: string[], run: { session?: string; flags?: string } = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'index.ts'), 'board', 'folder', ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
      KORTIX_TOKEN: 'agent-token',
      KORTIX_PROJECT_ID: 'p1',
      KORTIX_SESSION_ID: run.session ?? 'sess-1',
      KORTIX_FEATURE_FLAGS: run.flags ?? 'kortix_v2_ux',
      NO_COLOR: '1',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr, out: stdout + stderr };
}

const last = () => requests.at(-1)!;
const folderRequests = () => requests.filter((request) => request.path.includes('/chat-folder')).length;

describe('kortix board folder (inside a session)', () => {
  test('files its own session with the session token; the name is sent collapsed and the stored spelling is printed', async () => {
    const run = await cli(['  launch   PLAN ']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Filed in "Launch plan". It holds 2 sessions of this chat.');
    expect(last()).toEqual({ method: 'PUT', path: '/v1/workspaces/p1/sessions/sess-1/chat-folder', auth: 'Bearer agent-token', body: { name: 'launch PLAN' } });
  });

  test('--clear sends a null name; --json prints the answer', async () => {
    const run = await cli(['--clear', '--json']);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ folder: null, sessions: 0 });
    expect(last()).toMatchObject({ method: 'PUT', body: { name: null } });
  });

  test('no name, ls and list read the folders', async () => {
    for (const args of [[], ['ls'], ['LIST']]) {
      const run = await cli(args);
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('This session is in "Launch plan".');
      expect(run.stdout).toMatch(/Hiring\s+1 session/);
      expect(last()).toMatchObject({ method: 'GET', path: '/v1/workspaces/p1/sessions/sess-1/chat-folder', auth: 'Bearer agent-token' });
    }
  });

  test('a name after -- is a name, even ls or a leading dash', async () => {
    expect((await cli(['--', 'ls'])).code).toBe(0);
    expect(last()).toMatchObject({ method: 'PUT', body: { name: 'ls' } });
    expect((await cli(['--', '-Q3 close'])).code).toBe(0);
    expect(last()).toMatchObject({ method: 'PUT', body: { name: '-Q3 close' } });
  });

  test("another session's refusal exits 1 with the API message", async () => {
    const run = await cli(['Launch plan'], { session: 'sess-other' });
    expect(run.code).toBe(1);
    expect(run.out).toContain("Only the session's own token files it in a folder.");
  });
});

describe('kortix board folder input', () => {
  test('bad input exits 2 before any request', async () => {
    const before = requests.length;
    const cases: Array<[string[], string]> = [
      [['Launch', 'plan'], 'one quoted argument'],
      [['   '], 'The folder name is empty'],
      [['x'.repeat(61)], 'at most 60'],
      [['Launch plan', '--clear'], 'not both'],
      [['Launch plan', '--now'], 'Unknown option --now'],
      // An agent that clears by analogy with `remind cancel` names no folder "rm".
      [['rm'], '--clear takes this session out'],
      [['Clear'], 'has no "Clear"'],
    ];
    for (const [args, message] of cases) {
      const run = await cli(args);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(message);
    }
    expect(requests.length).toBe(before);
  });

  test('a 60-character name of wide characters passes', async () => {
    expect((await cli(['é'.repeat(60)])).code).toBe(0);
    expect(last().body).toEqual({ name: 'é'.repeat(60) });
  });

  test('outside a session it is refused without a folder request; a workspace without kortix_v2_ux exits 1', async () => {
    // A shell with a token asks the API which session the token belongs to (`/me`); it sends no folder request.
    const before = folderRequests();
    const outside = await cli(['Launch plan'], { session: '' });
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain('Only an agent files a session');
    const off = await cli(['Launch plan'], { flags: 'reminders' });
    expect(off.code).toBe(1);
    expect(off.out).toContain('kortix_v2_ux');
    expect(folderRequests()).toBe(before);
  });

  test('--help prints the board help, which names folder', async () => {
    const run = await cli(['--help']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('folder "<name>"');
    expect(run.stdout).toContain('--clear');
  });
});
