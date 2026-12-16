import { describe, expect, test } from 'bun:test';

import { resolveHomeLanding } from './home-landing';

const base = { flagLoading: false, channelsOn: false, setup: 'done' } as const;

describe('resolveHomeLanding', () => {
  test('Review is the home, with Spaces off or on, and without waiting for a flag', () => {
    expect(resolveHomeLanding(base)).toEqual({ kind: 'review' });
    expect(resolveHomeLanding({ ...base, channelsOn: true })).toEqual({ kind: 'review' });
    expect(resolveHomeLanding({ ...base, flagLoading: true })).toEqual({ kind: 'review' });
  });

  test('New session (`?new=1`): the composer, never Review or the space', () => {
    expect(resolveHomeLanding({ ...base, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, flagLoading: true, newSessionRequested: true })).toEqual({ kind: 'home' });
  });

  test('a prompt to send (`?q=`): the composer that sends it, never Review', () => {
    expect(resolveHomeLanding({ ...base, promptPending: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, promptPending: true })).toEqual({ kind: 'space' });
  });

  test('a prompt to send while the Spaces flag loads: wait, so neither home nor the space flashes first', () => {
    expect(resolveHomeLanding({ ...base, flagLoading: true, promptPending: true })).toEqual({ kind: 'wait' });
  });

  test('a workspace whose setup is not finished opens on home, where the setup wizard draws, never Review', () => {
    expect(resolveHomeLanding({ ...base, setup: 'pending' })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, setup: 'pending', channelsOn: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, setup: 'pending', flagLoading: true })).toEqual({ kind: 'home' });
  });

  test('while the workspace row loads: wait, so Review never flashes before the setup', () => {
    expect(resolveHomeLanding({ ...base, setup: 'loading' })).toEqual({ kind: 'wait' });
  });

  test('the first chat (`?chat=first`, the setup exit and the trial return): home, never Review', () => {
    expect(resolveHomeLanding({ ...base, firstChatRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, setup: 'loading', firstChatRequested: true })).toEqual({ kind: 'home' });
  });
});
