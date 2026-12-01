import { expect, mock, test } from 'bun:test';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { persistDictationDraft, useComposerDraftStore } from './composer-draft-store';

test('dictation waits for the actual device write containing draft and completion together', async () => {
  await useComposerDraftStore.persist.rehydrate();
  let release: (() => void) | undefined;
  let payload = '';
  const original = AsyncStorage.setItem;
  AsyncStorage.setItem = mock(async (_name: string, value: string) => {
    payload = value;
    await new Promise<void>((resolve) => { release = resolve; });
  });
  let done = false;
  try {
    const saving = persistDictationDraft('synthetic-key', 'synthetic words', 'synthetic-clip').then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    const state = JSON.parse(payload).state;
    expect(state.consumedDictation['synthetic-clip']).toBe(true);
    expect(JSON.stringify(state.drafts)).toContain('synthetic words');
    release?.();
    await saving;
    expect(done).toBe(true);
  } finally { AsyncStorage.setItem = original; }
});

test('a rejected device write rejects the dictation acknowledgement', async () => {
  const original = AsyncStorage.setItem;
  AsyncStorage.setItem = mock(async () => { throw new Error('disk full'); });
  try {
    await expect(persistDictationDraft('synthetic-failed', 'words', 'failed-clip')).rejects.toThrow('disk full');
  } finally { AsyncStorage.setItem = original; }
});
