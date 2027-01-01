/**
 * The whole `App` on OpenTUI's headless renderer, over a local fake API and a
 * fake computer agent: what a typed command does to the screen, and how this
 * computer's requests and gate behave. Every assertion reads the frame, the
 * agent's argv or the HTTP log, so the tests hold wherever the code lives.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { testRender } from '@opentui/react/test-utils';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';

import { App, type AppProps } from './app.tsx';
import type { ResolvedHost } from './auth/hosts.ts';
import { initKortix, resetKortixForTest } from './kortix.ts';
import { DEFAULT_UI } from './layout/ui-prefs.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = ['AGENT_TUNNEL_HOME', 'KORTIX_BIN', 'KORTIX_DISABLE_SANDBOX_ENV_FILE', 'KORTIX_TOKEN', 'KORTIX_TUI_COMPUTER_GATE', 'PT_BOX', 'SSH_CONNECTION', 'SSH_TTY'];
const savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
const savedTty = [process.stdin.isTTY, process.stdout.isTTY] as const;

let server: ReturnType<typeof Bun.serve>;
let host: ResolvedHost;
let home: string;
/** `METHOD /path body` of every request. */
let requests: string[];
/** `GET /tunnel/connections`. */
let computers: Record<string, unknown>[];
let unmount: (() => Promise<void>) | null = null;
/** The 1 s and 2 s intervals of the app, driven by hand: no test waits on them. */
let polls: Map<unknown, { ms: number; run: () => void }>;
let restoreTimers: () => void;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

function setTty(stdin: boolean, stdout: boolean) {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      requests.push(`${request.method} ${pathname} ${await request.text()}`);
      if (pathname.endsWith('/tunnel/connections')) return Response.json(computers);
      if (request.method === 'POST' && pathname.endsWith('/sessions'))
        return Response.json({ session_id: 'bbbbbbbb-new' });
      if (request.method === 'PATCH') return Response.json({});
      return new Response('{}', { status: 404 });
    },
  });
  host = {
    name: 'test',
    backendUrl: `http://127.0.0.1:${server.port}/v1`,
    token: 'test-token',
    accountId: 'acc-1',
    userEmail: 'demo@example.test',
    source: 'config',
  };
  initKortix(host);
});

beforeEach(() => {
  requests = [];
  computers = [];
  polls = new Map();
  home = mkdtempSync(join(tmpdir(), 'kortix-tui-agent-'));
  for (const name of ENV) delete process.env[name];
  // The agent: logs its argv, and a `connect` pairs this machine with the fake API.
  const agent = join(home, 'agent.sh');
  writeFileSync(
    agent,
    `#!/bin/sh\necho "$@" >> "${home}/argv"\n[ "$2" = connect ] && cp "${home}/paired.json" "${home}/config.json"\n[ -f "${home}/fail" ] && { cat "${home}/fail"; exit 1; }\nexit 0\n`,
    { mode: 0o755 },
  );
  file('paired.json', { tunnelId: 'tun-1', token: 'secret', apiUrl: host.backendUrl });
  // A suite that runs in a Kortix sandbox is not a TUI that runs in one.
  process.env.KORTIX_DISABLE_SANDBOX_ENV_FILE = '1';
  process.env.AGENT_TUNNEL_HOME = home;
  process.env.KORTIX_BIN = agent;
  setTty(false, false);
  const set = spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) => {
    if (ms !== 1_000 && ms !== 2_000) return realSetInterval(run, ms);
    const id = {};
    polls.set(id, { ms, run });
    return id;
  }) as typeof setInterval);
  const clear = spyOn(globalThis, 'clearInterval').mockImplementation(((id?: Timer) => {
    if (!polls.delete(id)) realClearInterval(id);
  }) as typeof clearInterval);
  restoreTimers = () => {
    set.mockRestore();
    clear.mockRestore();
  };
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  restoreTimers();
  rmSync(home, { recursive: true, force: true });
});

afterAll(() => {
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  setTty(...savedTty);
  resetKortixForTest();
  server.stop(true);
});

function file(name: string, body: unknown) {
  writeFileSync(join(home, name), JSON.stringify(body));
}

function ask(id: string, capability = 'filesystem') {
  file('access-request.json', { id, requestedAt: new Date().toISOString(), capability });
}

/** The agent's argv, one line per run. */
function agentRuns(): string[] {
  try {
    return readFileSync(join(home, 'argv'), 'utf8').trim().split('\n');
  } catch {
    return [];
  }
}

async function open(props: Partial<AppProps> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const setup = await testRender(
    <QueryClientProvider client={client}>
      <App host={host} projectId="proj-1" onQuit={() => {}} saveUi={() => {}} {...props} />
    </QueryClientProvider>,
    { width: 110, height: 30 },
  );
  const notify = spyOn(setup.renderer, 'triggerNotification').mockImplementation(() => true);
  // The terminal is away: a request also notifies.
  setup.renderer.emit('blur');
  unmount = () => act(async () => setup.renderer.destroy());
  const settle = async (ms = 30) => {
    await act(async () => void (await Bun.sleep(ms)));
    await setup.renderOnce();
    return setup.captureCharFrame();
  };
  const app = {
    client,
    notify,
    settle,
    /** The first frame that shows `text` (or, with `gone`, no longer shows it). */
    async until(text: string, gone = false): Promise<string> {
      for (let tries = 0; ; tries += 1) {
        const frame = await settle();
        if (frame.includes(text) !== gone) return frame;
        if (tries > 100) throw new Error(`${gone ? 'still shows' : 'never showed'} "${text}":\n${frame}`);
      }
    },
    async press(raw: string) {
      await act(async () => void (await setup.mockInput.pressKeys([raw])));
      return settle();
    },
    async run(command: string) {
      await act(async () => void (await setup.mockInput.typeText(command)));
      await settle();
      return app.press('\r');
    },
    /** Every poll of this period fires once. */
    async tick(ms: 1_000 | 2_000) {
      act(() => {
        for (const poll of [...polls.values()]) if (poll.ms === ms) poll.run();
      });
      return settle();
    },
  };
  await settle();
  return app;
}

const DRAFT = 'What should Kortix do?';

describe('a typed command', () => {
  test('without what it needs says so and runs nothing', async () => {
    const draft = await open();
    await draft.run('/rename x');
    await draft.until('/rename: needs an open session.');
    await unmount?.();
    const empty = await open({ projectId: null });
    await empty.run('/new hi');
    await empty.until('/new: needs a workspace');
    expect(requests.filter((line) => /^(PATCH|POST)/.test(line))).toEqual([]);
  });

  test('opens its panel above the input; Esc closes it', async () => {
    const app = await open();
    const status = await app.run('/status');
    expect(status).toContain('─ Status ─');
    expect(status).toContain('none (draft)');
    expect(await app.press('\x1b')).not.toContain('─ Status ─');
    expect(await app.run('/computer')).toContain('─ Computer ─');
  });

  test('opens its screen; Esc comes back to the input', async () => {
    const app = await open();
    expect(await app.run('/members')).toContain('─Workspace members─');
    await app.press('\x1b');
    await app.until(DRAFT);
    expect(await app.run('/providers Anthropic')).toContain('─Model providers─');
  });

  test('the session tabs: /new keeps the open one, /new <prompt> starts one, /close falls back to the neighbour, then the draft', async () => {
    const app = await open({
      initialSessionId: 'aaaaaaaa-old',
      initialUi: { ...DEFAULT_UI, tabs: { ...DEFAULT_UI.tabs, on: true } },
    });
    await app.run('/new');
    const draft = await app.until(DRAFT);
    expect(draft).toContain('aaaaaaaa');
    expect(draft).toContain('New session');
    expect(requests.some((line) => /^POST \S+\/sessions /.test(line))).toBe(false);

    await app.run('/new Fix the login bug');
    await app.until('bbbbbbbb');
    expect(requests).toContain('POST /v1/workspaces/proj-1/sessions {"initial_prompt":"Fix the login bug"}');

    await app.run('/close');
    expect(await app.until('bbbbbbbb', true)).toContain('! aaaaaaaa');
    await app.run('/close');
    expect(await app.until(DRAFT)).not.toContain('aaaaaaaa');
  });

  // The composer keeps an unsent draft per session: each test opens its own.
  test('/rename seeds the input with the title, then saves what was typed', async () => {
    const app = await open({ initialSessionId: 'cccccccc-old' });
    await app.run('/rename');
    await app.until('/rename cccccccc');
    await app.run(' two');
    await app.until('Renamed to cccccccc two.');
    expect(requests).toContain('PATCH /v1/workspaces/proj-1/sessions/cccccccc-old {"name":"cccccccc two"}');
  });

  test('the composer’s own commands change nothing in the shell', async () => {
    const app = await open({ initialSessionId: 'dddddddd-old' });
    await app.run('/stop');
    expect(await app.settle()).toContain('! dddddddd');
    expect(await app.settle()).not.toContain('Esc close');
  });

  test('/hosts and /quit reach the process owner', async () => {
    const calls: string[] = [];
    const app = await open({ onQuit: () => calls.push('quit'), onSwitchHost: () => calls.push('hosts') });
    await app.run('/hosts');
    await app.run('/quit');
    expect(calls).toEqual(['hosts', 'quit']);
  });
});

describe('a session asks to use this computer', () => {
  const LINE = "A Kortix session asks to use this computer's files.";

  test('asks once per request, and an answered one never comes back', async () => {
    const app = await open();
    ask('req-1');
    expect(await app.tick(1_000)).toContain(LINE);
    await app.tick(1_000);
    expect(app.notify.mock.calls).toEqual([[LINE, 'Kortix']]);

    await app.press('y');
    await app.until('Allowed for 24 h. /computer changes it');
    expect(agentRuns()).toEqual(['__computer-agent access --allow-for 1440 --json']);
    // The agent's file is still there: the same id stays settled.
    expect(await app.tick(1_000)).not.toContain(LINE);

    ask('req-2');
    expect(await app.tick(1_000)).toContain(LINE);
    expect(app.notify).toHaveBeenCalledTimes(2);
    await app.press('n');
    await app.until('Refused for 10 minutes');
    expect(agentRuns()[1]).toBe('__computer-agent access --deny --json');

    ask('req-3');
    await app.tick(1_000);
    expect(await app.press('\x1b')).not.toContain(LINE);
    expect(await app.tick(1_000)).not.toContain(LINE);
    expect(agentRuns()).toHaveLength(2);
  });

  test('a refused answer shows the agent’s reason; a request that ends closes its sheet', async () => {
    ask('req-1');
    writeFileSync(join(home, 'fail'), '{"error":"The agent is busy"}');
    const app = await open();
    await app.until(LINE);
    await app.press('y');
    await app.until('The agent is busy');

    ask('req-2');
    expect(await app.tick(1_000)).toContain(LINE);
    writeFileSync(join(home, 'access-request.json'), 'not json');
    expect(await app.tick(1_000)).not.toContain(LINE);
  });

  test('inside a Kortix session nothing polls', async () => {
    process.env.KORTIX_TOKEN = 'sandbox-token';
    setTty(true, true);
    ask('req-1');
    const app = await open();
    expect(await app.settle()).not.toContain(LINE);
    expect([...polls.values()]).toEqual([]);
  });
});

test('a request on another of their computers is announced once, and says where to answer', async () => {
  const pendingRequest = { capability: 'filesystem', requestedAt: '2026-01-01T00:00:00.000Z' };
  const row = { tunnelId: 'tun-2', name: 'Studio', isLive: true, access: { mode: 'ask', grantedUntil: null, pendingRequest } };
  computers = [row];
  const app = await open();
  await app.until('answer in the Kortix app on Studio');
  computers = [{ ...row, lastHeartbeatAt: 'later' }];
  await act(() => app.client.invalidateQueries());
  await app.settle();
  expect(app.notify).toHaveBeenCalledTimes(1);

  computers = [{ ...row, access: { ...row.access, pendingRequest: { ...pendingRequest, requestedAt: 'next' } } }];
  await act(() => app.client.invalidateQueries());
  await app.settle();
  expect(app.notify).toHaveBeenCalledTimes(2);
});

describe('the computer gate', () => {
  test('holds the input until this computer is connected, resumed and live; every timer ends with the app', async () => {
    setTty(true, true);
    const app = await open();
    await app.until('Connect this computer');
    expect(await app.press('x')).not.toContain('› x');
    await app.press('\r');
    await app.until('Computer connected');
    expect(agentRuns()[0]).toStartWith('__computer-agent connect');

    // Paired, but no computer of theirs is live: resume it.
    await app.until('This computer is not online');
    writeFileSync(join(home, 'fail'), '{"error":"The agent is busy"}');
    await app.press('\r');
    await app.until('The agent is busy');
    await app.until('Enter resume');
    rmSync(join(home, 'fail'));
    computers = [{ tunnelId: 'tun-1', name: 'Laptop', isLive: true }];
    await app.press('\r');
    await app.until('This computer is not online', true);
    expect(agentRuns().slice(1)).toEqual(['__computer-agent start', '__computer-agent start']);

    await app.run('/status');
    await app.until('─ Status ─');
    await unmount?.();
    unmount = null;
    expect([...polls.values()]).toEqual([]);
  });

  test('follows the agent’s files while it waits, and stands aside for a command panel', async () => {
    setTty(true, true);
    const app = await open({ onboarded: false, saveOnboarded: () => {} });
    await app.settle(60);
    expect(await app.settle()).not.toContain('Connect this computer');
    await app.press('\x1b');
    await app.until('Connect this computer');
    file('config.json', { tunnelId: 'tun-1', token: 'secret', apiUrl: host.backendUrl });
    expect(await app.tick(2_000)).toContain('This computer is not online');
  });

  test('never covers a screen; it is back with the input', async () => {
    setTty(true, true);
    computers = [{ tunnelId: 'tun-1', name: 'Laptop', isLive: true }];
    const app = await open();
    await app.run('/members');
    computers = [];
    await act(() => app.client.invalidateQueries());
    await app.settle();
    // No gate, so its 2 s poll is not running and Esc is the screen's.
    expect([...polls.values()].map((poll) => poll.ms)).toEqual([1_000]);
    await app.press('\x1b');
    await app.until('Connect this computer');
  });

  test('/computer connects, and gives the input back', async () => {
    const app = await open();
    await app.run('/computer');
    await app.press('\r');
    expect(await app.until('Computer connected')).not.toContain('─ Computer ─');
    expect(await app.press('x')).toContain('› x');
  });

  test('on a remote machine Enter only checks again', async () => {
    setTty(true, true);
    process.env.PT_BOX = '1';
    const app = await open();
    await app.until('Connect your own computer');
    computers = [{ tunnelId: 'tun-9', name: 'Laptop', isLive: true }];
    await app.press('\r');
    await app.until('Connect your own computer', true);
    expect(agentRuns()).toEqual([]);
  });

  test('s skips it for this run, and the input takes text again', async () => {
    setTty(true, true);
    const app = await open();
    await app.until('Connect this computer');
    await app.press('s');
    await app.until('Skipped for this run. /computer connects it later.');
    expect(await app.press('x')).toContain('› x');
    expect([...polls.values()].map((poll) => poll.ms)).toEqual([1_000]);
  });
});
