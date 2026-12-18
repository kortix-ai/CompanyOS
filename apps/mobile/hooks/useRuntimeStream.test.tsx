import { afterEach, beforeAll, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { useStreamHealthStore } from '@/lib/session/live-updates';

/**
 * The app asks the SDK for a fresh connection on Reconnect and after a while
 * in the background. The SDK replaces the connection without reporting a
 * loss, so the app forgets first that the old one heard the computer
 * (KRTX-5796): only a runtime event on the new connection says it answers.
 */

const sent: string[] = [];
let appStateListener: ((next: string) => void) | null = null;

mock.module('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_: string, listener: (next: string) => void) => {
      appStateListener = listener;
      return {
        remove: () => {
          appStateListener = null;
        },
      };
    },
  },
}));
mock.module('@kortix/sdk', () => ({ notifyHostSignal: (signal: string) => sent.push(signal) }));
mock.module('@/lib/haptics', () => ({ haptics: { success() {} } }));
mock.module('@/lib/sounds', () => ({ playSound: async () => {} }));
mock.module('@/lib/network/use-online-status', () => ({ subscribeOnlineStatus: () => () => {} }));

let useRuntimeStream: typeof import('./useRuntimeStream').useRuntimeStream;

function Probe() {
  useRuntimeStream();
  return null;
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ useRuntimeStream } = await import('./useRuntimeStream'));
});

let unmount: () => void = () => {};
beforeEach(async () => {
  jest.useFakeTimers();
  sent.length = 0;
  const store = useStreamHealthStore.getState();
  store.dispatch({ type: 'stopped' });
  // A connection that has heard the computer.
  store.dispatch({ type: 'connecting', at: Date.now() });
  store.dispatch({ type: 'open', at: Date.now() });
  store.dispatch({ type: 'runtime-event' });
  let tree: { unmount: () => void } | null = null;
  await act(async () => {
    tree = create(<Probe />);
  });
  unmount = () => act(() => tree?.unmount());
});

afterEach(() => {
  unmount();
  jest.useRealTimers();
});

const answered = () => useStreamHealthStore.getState().health.runtimeAnswered;

describe('useRuntimeStream', () => {
  test('Reconnect forgets what the old connection heard, then asks for a fresh one', () => {
    expect(answered()).toBe(true);
    useStreamHealthStore.getState().reconnect();
    expect(answered()).toBe(false);
    expect(sent).toEqual(['retry']);
    // The connection itself stays up: no pill for a reconnect.
    expect(useStreamHealthStore.getState().health.phase).toBe('connected');
  });

  test('back from a long background: a fresh connection, and the evidence with it', () => {
    appStateListener?.('background');
    jest.advanceTimersByTime(15_000);
    appStateListener?.('active');
    expect(sent).toEqual(['visible', 'retry']);
    expect(answered()).toBe(false);
  });

  test('back from a short app switch: the same connection, and what it heard still counts', () => {
    appStateListener?.('background');
    jest.advanceTimersByTime(2_000);
    appStateListener?.('active');
    expect(sent).toEqual(['visible']);
    expect(answered()).toBe(true);
  });
});
