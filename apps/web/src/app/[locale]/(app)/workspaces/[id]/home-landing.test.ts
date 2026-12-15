import { describe, expect, test } from 'bun:test';

import { resolveHomeLanding } from './home-landing';

const base = { flagLoading: false, channelsOn: false };

describe('resolveHomeLanding', () => {
  test('waits while the flag loads: home never mounts under a redirect', () => {
    expect(resolveHomeLanding({ ...base, flagLoading: true })).toEqual({ kind: 'wait' });
    expect(resolveHomeLanding({ ...base, flagLoading: true, channelsOn: true })).toEqual({ kind: 'wait' });
  });

  test('spaces off: project home', () => {
    expect(resolveHomeLanding(base)).toEqual({ kind: 'home' });
  });

  test("spaces on: the person's own space, at once", () => {
    expect(resolveHomeLanding({ ...base, channelsOn: true })).toEqual({ kind: 'space' });
  });

  test('spaces on with a new-session request (`?new=1`): project home, never the space', () => {
    expect(resolveHomeLanding({ ...base, channelsOn: true, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, flagLoading: true, newSessionRequested: true })).toEqual({ kind: 'wait' });
  });
});

describe('resolveHomeLanding with review_home', () => {
  const on = { ...base, reviewHomeOn: true };

  test('flag on: Review is the home, with Spaces off or on', () => {
    expect(resolveHomeLanding(on)).toEqual({ kind: 'review' });
    expect(resolveHomeLanding({ ...on, channelsOn: true })).toEqual({ kind: 'review' });
  });

  test('flag on, still loading: wait, so neither home nor the space flashes first', () => {
    expect(resolveHomeLanding({ ...on, flagLoading: true })).toEqual({ kind: 'wait' });
  });

  test('flag on with New session (`?new=1`): the composer, never Review', () => {
    expect(resolveHomeLanding({ ...on, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...on, channelsOn: true, newSessionRequested: true })).toEqual({ kind: 'home' });
  });

  test('flag on with a prompt to send (`?q=`): the composer that sends it, never Review', () => {
    expect(resolveHomeLanding({ ...on, promptPending: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...on, channelsOn: true, promptPending: true })).toEqual({ kind: 'space' });
  });

  test('flag off: unchanged', () => {
    expect(resolveHomeLanding({ ...base, reviewHomeOn: false })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, reviewHomeOn: false })).toEqual({ kind: 'space' });
  });
});
