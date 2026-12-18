import { afterEach, beforeAll, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { configureKortix } from '@kortix/sdk';
import {
  liveUpdatesView,
  STREAM_STALLED_MS,
  useStreamHealthStore,
} from '@/lib/session/live-updates';
import { createStreamSignalBridge } from '@/lib/session/runtime-stream';

/**
 * The two readers of the live stream's health, together (KRTX-5796): the
 * thread's "Live updates paused" pill reads whether the API connection is up,
 * and the computer status reads whether the computer answers. On the session
 * stream the API's heartbeats open the connection whatever the computer does,
 * so an open connection must not stand in for a computer that answers.
 */

mock.module('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));

let useSandboxReachability: typeof import('./useSandboxReachability').useSandboxReachability;

const SANDBOX = 'http://box.test';
const originalFetch = globalThis.fetch;
let healthStatus = 502;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useSandboxReachability } = await import('./useSandboxReachability'));
  configureKortix({ backendUrl: 'http://api.test/v1', getToken: async () => 'token' });
});

beforeEach(() => {
  jest.useFakeTimers();
  useStreamHealthStore.getState().dispatch({ type: 'stopped' });
  healthStatus = 502;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url !== `${SANDBOX}/kortix/health`) throw new TypeError(`unexpected fetch ${url}`);
      return healthStatus === 200
        ? Response.json({ status: 'ok', runtimeReady: true })
        : new Response('Bad Gateway', { status: healthStatus });
    },
    { preconnect: originalFetch.preconnect }
  );
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

/** The SDK's stream signals, through the app's real bridge into the real store. */
const signal = createStreamSignalBridge({
  dispatch: (event) => useStreamHealthStore.getState().dispatch(event),
  playCue: () => {},
  isForeground: () => true,
});
/** Any runtime event: one the cues ignore. */
const runtimeEvent = {
  type: 'event',
  event: {
    id: 'e1',
    type: 'lsp.client.diagnostics',
    properties: { serverID: 'ts', path: '/a.ts' },
  },
} as const;

let latest: ReturnType<typeof useSandboxReachability> | null = null;
function Probe() {
  latest = useSandboxReachability(SANDBOX);
  return null;
}

/** Let the probes due in `ms` run, and their fetches settle. */
async function elapse(ms: number) {
  for (let step = 0; step < ms; step += 1_000) {
    await act(async () => {
      jest.advanceTimersByTime(1_000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  }
}

async function mount() {
  let tree: { unmount: () => void } | null = null;
  await act(async () => {
    tree = create(<Probe />);
  });
  return () => act(() => tree?.unmount());
}

const pill = () => liveUpdatesView(useStreamHealthStore.getState().health, Date.now()).paused;

describe('useSandboxReachability with the live stream', () => {
  test('heartbeats keep the pill away but do not hide a computer that stopped answering', async () => {
    signal({ type: 'connecting' });
    signal({ type: 'open' }); // The API's first heartbeat: no runtime event.
    const unmount = await mount();
    await elapse(3_000 + 30_000);
    expect(latest?.connection).toBe('unreachable');
    expect(latest?.reachable).toBe(false);
    expect(pill()).toBe(false);
    unmount();
  });

  test('a healthy idle session reads live with no pill, however long it stays idle', async () => {
    healthStatus = 200;
    signal({ type: 'connecting' });
    signal({ type: 'open' });
    const unmount = await mount();
    await elapse(STREAM_STALLED_MS + 15_000);
    expect(latest?.connection).toBe('live');
    expect(pill()).toBe(false);
    unmount();
  });

  test('a runtime event is the computer answering: a missed probe on a busy box stays live', async () => {
    signal({ type: 'connecting' });
    signal({ type: 'open' });
    signal(runtimeEvent);
    const unmount = await mount();
    await elapse(3_000 + 30_000);
    expect(latest?.connection).toBe('live');

    // Reconnect, or the app back from the background: the SDK closes the
    // stream and opens a fresh one. What the old one heard no longer counts.
    await act(async () => {
      signal({ type: 'closed' });
      signal({ type: 'connecting' });
      signal({ type: 'open' });
    });
    await elapse(30_000);
    expect(latest?.connection).toBe('unreachable');
    expect(pill()).toBe(false);

    // The computer answers on the new connection: live at once.
    await act(async () => signal(runtimeEvent));
    expect(latest?.connection).toBe('live');

    // A lost connection forgets it too.
    await act(async () => signal({ type: 'lost' }));
    await elapse(30_000);
    expect(latest?.connection).toBe('unreachable');
    unmount();
  });
});
