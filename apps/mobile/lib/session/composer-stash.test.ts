import { describe, expect, test } from 'bun:test';

import { clearComposerStashes, composerStashGeneration, stashComposer, takeComposerStash } from './composer-stash';

const paste = { id: 'p1', text: 'long text' } as never;
const file = { uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg' } as never;

describe('composer stash', () => {
  test('a stash is taken once', () => {
    stashComposer('session:a', { pastes: [paste], files: [file] });
    expect(takeComposerStash('session:a')).toEqual({ pastes: [paste], files: [file] });
    expect(takeComposerStash('session:a')).toBeNull();
  });

  test('an empty stash removes the key', () => {
    stashComposer('session:b', { pastes: [paste], files: [] });
    stashComposer('session:b', { pastes: [], files: [] });
    expect(takeComposerStash('session:b')).toBeNull();
  });

  test('a composer mounted before a sign-out cannot stash after it', () => {
    const mountedIn = composerStashGeneration();
    clearComposerStashes();
    stashComposer('session:d', { pastes: [paste], files: [] }, mountedIn);
    expect(takeComposerStash('session:d')).toBeNull();
  });

  test('sign-out clears every stash', () => {
    stashComposer('session:c', { pastes: [], files: [file] });
    clearComposerStashes();
    expect(takeComposerStash('session:c')).toBeNull();
  });
});
