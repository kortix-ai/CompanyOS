import { describe, expect, test } from 'bun:test';

import type { ComputerHere } from '@kortix/cli/src/commands/computer.ts';
import type { SessionComputerStatus } from '@kortix/sdk';

import {
  computerConnectToast,
  computerGate,
  computerKeyAction,
  computerStatusLines,
  computerRequestLine,
  remoteMachine,
} from './offer.ts';

const ORIGIN = 'https://api.example.test';
const base = { here: { kind: 'not_connected' } as const };

describe('the copy', () => {
  test('a connect ends in one toast line: the result, or what failed and the fix', () => {
    const connected: ComputerHere = {
      kind: 'connected',
      apiUrl: null,
      state: 'online',
      access: null,
      grantedUntil: null,
      keepAwake: false,
      capabilities: [],
    };
    expect(computerConnectToast({ code: 0, error: null }, connected)).toEqual({
      message: 'Computer connected',
      kind: 'info',
    });
    expect(
      computerConnectToast(
        {
          code: 127,
          error: 'Could not run npx. Install Node.js, or the Kortix desktop app, and try again.',
        },
        base.here,
      ),
    ).toEqual({
      message:
        'Could not connect this computer. Install Node.js, or the Kortix desktop app, and try again.',
      kind: 'error',
    });
    expect(computerConnectToast({ code: 130, error: null }, base.here)).toEqual({
      message: 'Connect cancelled',
      kind: 'info',
    });
    expect(computerConnectToast({ code: 1, error: null }, base.here)).toEqual({
      message:
        'Could not connect this computer. Run /computer to try again, or kortix computer connect in a terminal.',
      kind: 'error',
    });
    // The agent ended well but this host's sessions still cannot reach it.
    expect(computerConnectToast({ code: 0, error: null }, base.here).kind).toBe('error');
  });
});

describe('/computer', () => {
  test('not connected: the state and how to connect', () => {
    expect(
      computerStatusLines({
        here: base.here,
        hostOrigin: ORIGIN,
        session: undefined,
        hasSession: false,
      }),
    ).toEqual([
      { label: 'this computer', value: 'Not connected' },
      { label: 'host', value: ORIGIN },
      { label: 'this session', value: '—' },
    ]);
  });

  test("connected: the API, the access mode, the switches, and this session's link", () => {
    const here: ComputerHere = {
      kind: 'connected',
      apiUrl: `${ORIGIN}/v1/tunnel`,
      state: 'online',
      access: 'ask',
      grantedUntil: null,
      keepAwake: false,
      capabilities: ['filesystem', 'shell'],
    };
    const session: SessionComputerStatus = {
      linked: true,
      computer: { name: 'Synthetic Mac', os: 'macos', user: 'you', home: '/Users/you' },
      allows: { files: true, write: true, clipboard: true, open: true, notify: false },
      mount: { state: 'mounted' },
      mapped: ['/Users/you'],
      unavailable: null,
      since: '2026-12-05T12:00:00.000Z',
    };
    expect(computerStatusLines({ here, hostOrigin: ORIGIN, session, hasSession: true })).toEqual([
      { label: 'this computer', value: 'Connected · Online' },
      { label: 'API', value: `${ORIGIN}/v1/tunnel` },
      { label: 'access', value: 'Ask each time' },
      { label: 'keep awake', value: 'Off' },
      { label: 'switches', value: 'Files, Terminal' },
      { label: 'this session', value: 'Linked to Synthetic Mac · files, write, clipboard, open' },
    ]);
  });

  test('the session line names why there is no link, or that it is not known yet', () => {
    const lines = (session: unknown) =>
      computerStatusLines({
        here: base.here,
        hostOrigin: ORIGIN,
        session: session as never,
        hasSession: true,
      }).at(-1);
    expect(lines(undefined)).toEqual({ label: 'this session', value: 'Not read yet' });
    expect(lines(null)).toEqual({
      label: 'this session',
      value: 'This session runs an older daemon without the computer link',
    });
    expect(
      lines({
        linked: false,
        unavailable: {
          reason: 'not_private',
          message: 'A shared session never reaches a computer.',
        },
      }),
    ).toEqual({ label: 'this session', value: 'A shared session never reaches a computer.' });
  });

  test('another host: named, so the person knows why sessions here cannot reach it', () => {
    expect(
      computerStatusLines({
        here: { kind: 'other_host', apiUrl: 'https://other.test/v1/tunnel' },
        hostOrigin: ORIGIN,
        session: undefined,
        hasSession: false,
      })[0],
    ).toEqual({
      label: 'this computer',
      value: 'Connected to https://other.test/v1/tunnel, not to this host',
    });
  });
});

describe('/computer keys: the tray actions', () => {
  const connected = (over: Partial<Extract<ComputerHere, { kind: 'connected' }>> = {}): ComputerHere => ({
    kind: 'connected',
    apiUrl: `${ORIGIN}/v1/tunnel`,
    state: 'online',
    access: 'ask',
    grantedUntil: null,
    keepAwake: false,
    capabilities: ['filesystem'],
    ...over,
  });

  test('a cycles the access mode: ask → always → off → ask', () => {
    expect(computerKeyAction('a', connected({ access: 'ask' }))).toEqual({ kind: 'access', mode: 'always' });
    expect(computerKeyAction('a', connected({ access: 'always' }))).toEqual({ kind: 'access', mode: 'off' });
    expect(computerKeyAction('a', connected({ access: 'off' }))).toEqual({ kind: 'access', mode: 'ask' });
    expect(computerKeyAction('a', connected({ access: null }))).toEqual({ kind: 'access', mode: 'off' });
  });

  test('g allows for 24 h, r revokes, w toggles keep awake, p pauses an online agent and resumes any other', () => {
    expect(computerKeyAction('g', connected())).toEqual({ kind: 'allow', minutes: 1440 });
    expect(computerKeyAction('r', connected())).toEqual({ kind: 'revoke' });
    expect(computerKeyAction('w', connected({ keepAwake: true }))).toEqual({ kind: 'keep-awake', on: false });
    expect(computerKeyAction('p', connected({ state: 'online' }))).toEqual({ kind: 'pause' });
    expect(computerKeyAction('p', connected({ state: 'offline' }))).toEqual({ kind: 'resume' });
    expect(computerKeyAction('d', connected())).toEqual({ kind: 'disconnect' });
  });

  test('not connected: no key changes anything (Enter connects)', () => {
    expect(computerKeyAction('a', { kind: 'not_connected' })).toBeNull();
    expect(computerKeyAction('p', { kind: 'other_host', apiUrl: null })).toBeNull();
  });

  test('the rows say the allow and keep awake when they are on', () => {
    const now = Date.parse('2026-12-07T21:00:00.000Z');
    const lines = computerStatusLines({
      here: connected({ grantedUntil: '2026-12-08T21:00:00.000Z', keepAwake: true }),
      hostOrigin: ORIGIN,
      session: undefined,
      hasSession: false,
      nowMs: now,
    });
    expect(lines.find((line) => line.label === 'access')?.value).toBe('Ask each time · allowed for 24 h');
    expect(lines.find((line) => line.label === 'keep awake')?.value).toBe('On');
  });
});

describe('an approval request', () => {
  test('names what the session asks for', () => {
    expect(computerRequestLine({ id: 'r', requestedAt: '', capability: 'filesystem', method: 'computer.link', change: false })).toBe(
      'A Kortix session asks to use this computer\'s files.',
    );
    expect(computerRequestLine({ id: 'r', requestedAt: '', capability: 'shell', method: 'x', change: false })).toBe(
      'A Kortix session asks to use this computer\'s terminal.',
    );
    expect(computerRequestLine({ id: 'r', requestedAt: '', capability: null, method: null, change: true })).toBe(
      'Kortix asks to change when it may use this computer.',
    );
  });
});

describe('a remote machine', () => {
  test('a PTXP box or an SSH shell is remote; a local terminal is not', () => {
    expect(remoteMachine({ PT_BOX: 'main2' })).toBe(true);
    expect(remoteMachine({ SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 22' })).toBe(true);
    expect(remoteMachine({})).toBe(false);
  });
});

describe('the computer gate on the chat input', () => {
  const base = { here: { kind: 'not_connected' } as ComputerHere, computers: [], tty: true, inSession: false, remote: false, skipped: false, env: {} };
  const connected: ComputerHere = { kind: 'connected', apiUrl: null, state: 'offline', access: 'ask', grantedUntil: null, keepAwake: false, capabilities: [] };

  test('one of your computers live: no gate, also on a PTXP box', () => {
    expect(computerGate({ ...base, computers: [{ isLive: true, ownerUserId: 'me' }] })).toBe('none');
    expect(computerGate({ ...base, remote: true, computers: [{ isLive: true, ownerUserId: 'me' }] })).toBe('none');
    // An older server sends no owner: it is yours.
    expect(computerGate({ ...base, computers: [{ isLive: true }] })).toBe('none');
  });

  test('nothing live: connect here, resume a paired one, or connect your own when remote', () => {
    expect(computerGate(base)).toBe('connect');
    expect(computerGate({ ...base, here: connected })).toBe('resume');
    expect(computerGate({ ...base, remote: true })).toBe('elsewhere');
    // A live team machine is not yours.
    expect(computerGate({ ...base, computers: [{ isLive: true, ownerUserId: null }] })).toBe('connect');
  });

  test('never while the list loads, inside a session, without a terminal, after skip, or with the gate off', () => {
    expect(computerGate({ ...base, computers: undefined })).toBe('none');
    expect(computerGate({ ...base, inSession: true })).toBe('none');
    expect(computerGate({ ...base, tty: false })).toBe('none');
    expect(computerGate({ ...base, skipped: true })).toBe('none');
    expect(computerGate({ ...base, env: { KORTIX_TUI_COMPUTER_GATE: '0' } })).toBe('none');
  });
});
