import { describe, expect, test } from 'bun:test';
import { browserRequestCall, browserRequestIdOf, toolCallBrowserRequest } from './browser-request';

const call = (command: string) => ({ name: 'bash', input: { command } });

describe('browserRequestCall', () => {
  test('a request_human call on the Browser connector, with its reason', () => {
    expect(browserRequestCall('bash', { command: `kortix connectors call kortix-browser request_human '{"reason":"Sign in to Example"}'` })).toEqual({
      reason: 'Sign in to Example',
    });
    // The installed slug, and the JSON after other flags.
    expect(
      browserRequestCall('bash', { command: `cd /tmp && kortix connectors call kortix_browser request_human --account "Ex (a)" '{"reason":"Solve the captcha"}'` }),
    ).toEqual({ reason: 'Solve the captcha' });
    // No reason in the command (a JSON file, a variable): the card reads it from the result.
    expect(browserRequestCall('bash', { command: 'kortix connectors call kortix-browser request_human "$(cat args.json)"' })).toEqual({ reason: null });
  });

  test('anything else is none', () => {
    expect(browserRequestCall('bash', { command: 'kortix connectors call kortix-browser open --secrets-to /tmp/b.json' })).toBeNull();
    expect(browserRequestCall('bash', { command: 'echo "kortix connectors call kortix-browser request_human"' })).toBeNull();
    expect(browserRequestCall('bash', { command: 'kortix connectors call github request_human' })).toBeNull();
    expect(browserRequestCall('read', { path: 'request_human' })).toBeNull();
  });
});

describe('toolCallBrowserRequest', () => {
  const command = `kortix connectors call kortix-browser request_human '{"reason":"Sign in to Example"}'`;
  const done = (text: string, exit = 0) => ({ ...call(command), status: 'complete' as const, result: { content: [{ type: 'text' as const, text }], is_error: false, exit_code: exit } });

  test('a call that asked: the reason and the request id from its answer', () => {
    const answer = JSON.stringify({ status: 'waiting', request_id: 'hnd_01JZZZZZZZZZZZZZZZZZZZZZZZ', reason: 'Sign in to Example' }, null, 2);
    expect(toolCallBrowserRequest(done(answer))).toEqual({ reason: 'Sign in to Example', requestId: 'hnd_01JZZZZZZZZZZZZZZZZZZZZZZZ' });
  });

  test('still running: the card waits for the id', () => {
    expect(toolCallBrowserRequest({ ...call(command), status: 'running' })).toEqual({ reason: 'Sign in to Example', requestId: null });
  });

  test('a call that failed asked nothing', () => {
    expect(toolCallBrowserRequest(done('session_browser_none: This session has no browser open.', 1))).toBeNull();
    expect(toolCallBrowserRequest({ ...call(command), status: 'error' })).toBeNull();
  });
});

describe('browserRequestIdOf', () => {
  test('the handoff id in the answer, or null', () => {
    expect(browserRequestIdOf('{"request_id": "hnd_01JZZZZZZZZZZZZZZZZZZZZZZZ"}')).toBe('hnd_01JZZZZZZZZZZZZZZZZZZZZZZZ');
    expect(browserRequestIdOf('no id here')).toBeNull();
  });
});
