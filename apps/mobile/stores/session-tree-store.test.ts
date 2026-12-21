import { beforeEach, expect, test } from 'bun:test';
import { storage } from './in-memory-async-storage';
import { useSessionTreeStore } from './session-tree-store';

beforeEach(() => useSessionTreeStore.getState().reset());

test('Slack is sidebar-only, default off and scoped to the project', () => {
  expect(useSessionTreeStore.getState().showSlackByProject['p1'] ?? false).toBe(false);
  useSessionTreeStore.getState().setShowSlack('p1', true);
  expect(useSessionTreeStore.getState().showSlackByProject['p1']).toBe(true);
  expect(useSessionTreeStore.getState().showSlackByProject['p2'] ?? false).toBe(false);
  useSessionTreeStore.getState().setShowSlack('p1', false);
  expect(useSessionTreeStore.getState().showSlackByProject['p1']).toBe(false);
});

test('device storage restores Slack preference but never transient expanded rows', async () => {
  useSessionTreeStore.getState().setShowSlack('p1', true);
  useSessionTreeStore.getState().setChoice('p1:parent', true);
  const saved = storage.get('@sidebar_sources');
  expect(saved).toContain('p1');
  expect(saved).not.toContain('parent');
  useSessionTreeStore.getState().reset();
  if (!saved) throw new Error('Sidebar preference was not persisted');
  storage.set('@sidebar_sources', saved);
  await useSessionTreeStore.persist.rehydrate();
  expect(useSessionTreeStore.getState().showSlackByProject['p1']).toBe(true);
  expect(useSessionTreeStore.getState().choices).toEqual({});
  useSessionTreeStore.getState().reset();
  expect(useSessionTreeStore.getState().showSlackByProject).toEqual({});
});
