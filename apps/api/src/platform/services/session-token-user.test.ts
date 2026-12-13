import { describe, expect, test } from 'bun:test';
import { sessionTokenUserId } from './session-sandbox';

describe('sessionTokenUserId: the user a session token names', () => {
  test('a person asked: that person', () => {
    expect(sessionTokenUserId({ launcherUserId: 'owner', onBehalfOfUserId: 'person', serviceAccountId: 'sa', governed: true })).toBe('person');
  });
  test('nobody asked, a governed agent: the agent itself, never the launcher (the owner standing in)', () => {
    expect(sessionTokenUserId({ launcherUserId: 'owner', onBehalfOfUserId: null, serviceAccountId: 'sa', governed: true })).toBe('sa');
  });
  test('My Kortix or an ungoverned session (no service account or no grant): the launcher', () => {
    expect(sessionTokenUserId({ launcherUserId: 'owner', onBehalfOfUserId: null, serviceAccountId: null, governed: false })).toBe('owner');
    expect(sessionTokenUserId({ launcherUserId: 'owner', onBehalfOfUserId: null, serviceAccountId: 'sa', governed: false })).toBe('owner');
  });
});
