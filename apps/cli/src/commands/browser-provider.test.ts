import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../api/client.ts';
import { LOCAL_NAMESPACE, browserProviderCaptcha, browserProviderClose, browserProviderLaunch, deps, type CaptchaAnswer, type LaunchAnswer } from './browser-provider.ts';

const LOCAL_CDP = 'ws://127.0.0.1:41234/devtools/browser/00000000-0000-4000-8000-000000000000';
const CLOUD_CDP = 'wss://browser.example.test/cdp?t=synthetic';

const original = { ...deps };
let home: string;
let calls: Array<{ args: string[]; provider: string | undefined; namespace: string | undefined }>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kortix-browser-provider-'));
  process.env.KORTIX_CONFIG_FILE = join(home, 'config.json');
  process.env.AGENT_BROWSER_PROVIDER = 'kortix';
  calls = [];
  deps.runAgentBrowser = (args, env) => {
    calls.push({ args, provider: env.AGENT_BROWSER_PROVIDER, namespace: env.AGENT_BROWSER_NAMESPACE });
    if (args.includes('cdp-url')) return { code: 0, stdout: JSON.stringify({ success: true, data: { cdpUrl: LOCAL_CDP } }) };
    return { code: 0, stdout: '' };
  };
});

afterEach(() => {
  Object.assign(deps, original);
  rmSync(home, { recursive: true, force: true });
  delete process.env.KORTIX_CONFIG_FILE;
  delete process.env.AGENT_BROWSER_PROVIDER;
});

function answer(a: LaunchAnswer) {
  return async () => a;
}

describe('browser.launch', () => {
  test('the cloud browser: its CDP URL goes to agent-browser, with a cleanup that names only the run', async () => {
    let sent: Record<string, unknown> = {};
    deps.launch = async (_opts, body) => {
      sent = body;
      return { kind: 'cloud', cdp_url: CLOUD_CDP, run_id: 'run-1', browser: 'session', account: null, headful: true };
    };
    const reply = await browserProviderLaunch({ session: 'default', launchOptions: { headed: true } }, {});
    expect(sent).toEqual({ agent_browser_session: 'default', headed: true });
    expect(reply).toEqual({
      success: true,
      browser: { cdpUrl: CLOUD_CDP, directPage: false, metadata: { kortix_browser: 'session' }, cleanup: { kind: 'cloud', run_id: 'run-1' } },
    });
    expect(calls).toEqual([]);
  });

  test('the fallback agent-browser is a client: it never inherits the daemon marker of the daemon running the plugin', async () => {
    process.env.AGENT_BROWSER_DAEMON = '1';
    process.env.AGENT_BROWSER_SESSION = 'outer';
    let seen: Record<string, string | undefined> = {};
    const run = deps.runAgentBrowser;
    deps.runAgentBrowser = (args, env) => {
      seen = { daemon: env.AGENT_BROWSER_DAEMON, session: env.AGENT_BROWSER_SESSION };
      return run(args, env);
    };
    try {
      deps.launch = answer({ kind: 'local', reason: 'flag_off', message: 'off' });
      await browserProviderLaunch({ session: 'work' }, {});
    } finally {
      delete process.env.AGENT_BROWSER_DAEMON;
      delete process.env.AGENT_BROWSER_SESSION;
    }
    expect(seen).toEqual({ daemon: undefined, session: undefined });
  });

  test('the API answers local: the in-sandbox Chromium starts through agent-browser itself, without the provider', async () => {
    deps.launch = answer({ kind: 'local', reason: 'flag_off', message: 'off' });
    const reply = await browserProviderLaunch({ session: 'work' }, {});
    expect(reply.success).toBe(true);
    expect(reply.browser?.cdpUrl).toBe(LOCAL_CDP);
    expect(reply.browser?.cleanup).toEqual({ kind: 'local', session: 'work' });
    expect(calls.map((c) => c.args)).toEqual([
      ['--session', 'kb-work', 'open', 'about:blank'],
      ['--session', 'kb-work', '--json', 'get', 'cdp-url'],
    ]);
    // The inner agent-browser must not ask the plugin again (it would recurse).
    expect(calls.every((c) => c.provider === undefined && c.namespace === LOCAL_NAMESPACE)).toBe(true);
  });

  test('the API is unreachable: fall back to the in-sandbox Chromium', async () => {
    deps.launch = async () => {
      throw new Error('fetch failed');
    };
    const reply = await browserProviderLaunch({ session: 'default' }, {});
    expect(reply.browser?.cdpUrl).toBe(LOCAL_CDP);
  });

  test('a 5xx from the API: fall back', async () => {
    deps.launch = async () => {
      throw new ApiError(502, 'bad gateway', { error: 'x' });
    };
    expect((await browserProviderLaunch({}, {})).browser?.cdpUrl).toBe(LOCAL_CDP);
  });

  test('still starting: no fallback, no browser; the next command picks the same one up', async () => {
    deps.launch = async () => {
      throw new ApiError(409, 'starting', { code: 'session_browser_starting', error: 'The cloud browser is still starting.' });
    };
    const reply = await browserProviderLaunch({}, {});
    expect(reply.success).toBe(false);
    expect(calls).toEqual([]);
  });

  test('out of credits (402, like a sandbox start): refused, never a silent switch to another browser', async () => {
    deps.launch = async () => {
      throw new ApiError(402, 'no credits', { code: 'insufficient_credits', error: 'Out of credits.' });
    };
    const reply = await browserProviderLaunch({}, {});
    expect(reply).toEqual({ success: false, error: 'Out of credits.' });
    expect(calls).toEqual([]);
  });

  test('an unusable session name falls back to the default session', async () => {
    deps.launch = answer({ kind: 'local', reason: 'x', message: 'x' });
    await browserProviderLaunch({ session: '../../etc' }, {});
    expect(calls[0]!.args).toEqual(['--session', 'kb-default', 'open', 'about:blank']);
  });

  test('the local browser has no loopback CDP URL: the launch fails instead of handing over another endpoint', async () => {
    deps.launch = answer({ kind: 'local', reason: 'x', message: 'x' });
    deps.runAgentBrowser = (args) => (args.includes('cdp-url') ? { code: 0, stdout: JSON.stringify({ data: { cdpUrl: 'wss://elsewhere.example.test' } }) } : { code: 0, stdout: '' });
    expect((await browserProviderLaunch({}, {})).success).toBe(false);
  });
});

describe('browser.close', () => {
  test('a cloud browser: the API closes the run', async () => {
    let closed: Record<string, unknown> | null = null;
    deps.close = async (_opts, body) => {
      closed = body;
    };
    expect(await browserProviderClose({ kind: 'cloud', run_id: 'run-1' }, {})).toEqual({ success: true });
    expect(closed!).toEqual({ run_id: 'run-1' });
  });

  test('a close the API cannot take still answers success: the sweep deletes the browser when the session idles', async () => {
    deps.close = async () => {
      throw new Error('fetch failed');
    };
    expect(await browserProviderClose({ kind: 'cloud', run_id: 'run-1' }, {})).toEqual({ success: true });
  });

  test('the local browser: closed through the private namespace', async () => {
    await browserProviderClose({ kind: 'local', session: 'work' }, {});
    expect(calls).toEqual([{ args: ['--session', 'kb-work', 'close'], provider: undefined, namespace: LOCAL_NAMESPACE }]);
  });
});

describe('captcha.solve', () => {
  const state = { mode: 'auto', solved: 1, limit: 25, last: { type: 'recaptcha_v2', status: 'solved', code: null } };
  const answering = (a: CaptchaAnswer) => async () => a;

  test('solved: success, and the API answer is the data `plugin run` prints; only type and action reach the API', async () => {
    let sent: Record<string, unknown> = {};
    deps.solveCaptcha = async (_opts, body) => {
      sent = body;
      return { status: 'solved', captcha: state, captchas: [{ type: 'recaptcha_v2', outcome: 'solved', code: null }], message: 'Solved.' };
    };
    const reply = await browserProviderCaptcha({ type: 'recaptcha_v2', siteKey: 'synthetic', url: 'https://www.example.com/' }, {});
    expect(sent).toEqual({ type: 'recaptcha_v2' });
    expect(reply).toEqual({
      success: true,
      data: { status: 'solved', captcha: state, captchas: [{ type: 'recaptcha_v2', outcome: 'solved', code: null }], message: 'Solved.' },
    });
  });

  test('nothing open: success with status none (the browser may have solved it already)', async () => {
    deps.solveCaptcha = answering({ status: 'none', captcha: state, captchas: [], message: 'No open captcha.' });
    expect(await browserProviderCaptcha({}, {})).toMatchObject({ success: true, data: { status: 'none' } });
  });

  test('unavailable and failed: a failure whose text sends the agent to request_human', async () => {
    deps.solveCaptcha = answering({ status: 'unavailable', captcha: { ...state, mode: 'unavailable' }, captchas: [], message: 'Captcha solving is not available for this browser. Ask the person: kortix connectors call kortix-browser request_human' });
    const unavailable = await browserProviderCaptcha({}, {});
    expect(unavailable.success).toBe(false);
    expect(unavailable.error).toStartWith('captcha_unavailable: ');
    expect(unavailable.error).toContain('request_human');
    deps.solveCaptcha = answering({ status: 'failed', captcha: state, captchas: [{ type: 'cloudflare_challenge', outcome: 'failed', code: 'needs_own_exit' }], message: 'Not solved (needs_own_exit). Ask the person: … request_human' });
    expect((await browserProviderCaptcha({}, {})).error).toStartWith('captcha_failed: ');
  });

  test('a refusal from the API (no browser open): its code and message', async () => {
    deps.solveCaptcha = async () => {
      throw new ApiError(409, 'conflict', { code: 'session_browser_none', error: 'This session has no browser open.' });
    };
    expect(await browserProviderCaptcha({}, {})).toEqual({ success: false, error: 'session_browser_none: This session has no browser open.' });
  });
});
