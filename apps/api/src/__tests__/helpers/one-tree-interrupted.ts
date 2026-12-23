/**
 * Shared fixtures of the tests of a switch to one tree that fails or stops
 * part way (projects/one-tree/): a workspace folder to move, the row of
 * `one_tree_switches` that says where the switch is, and a process that stops
 * after its version landed and before the flag was stored.
 */
import { expect, spyOn } from 'bun:test';
import { oneTreeSwitches } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { switchToOneTree } from '../../projects/one-tree/move';
import * as undo from '../../projects/one-tree/undo';
import { db } from '../../shared/db';
import { refusalOf } from './config-import';
import { CONFIG, driveFiles, flagsOf, type OneTreeWorkspace } from './one-tree-switch';
import { configFiles } from './repo-sync';

export const FOLDER: Record<string, string> = { 'scripts/sync.py': 'print("sync")\n', 'README.md': '# Synthetic\n', 'Memory/notes.md': '# Notes\n', 'Memory/deals/open.md': '# Open\n' };
export const MOVED: Record<string, string> = { 'scripts/sync.py': FOLDER['scripts/sync.py']!, 'README.md': FOLDER['README.md']! };

export const switchRow = async (ws: OneTreeWorkspace) => (await db.select().from(oneTreeSwitches).where(eq(oneTreeSwitches.projectId, ws.projectId)))[0] ?? null;
/** The process that held the switch stopped long ago. */
export const leaseRanOut = (ws: OneTreeWorkspace) => db.update(oneTreeSwitches).set({ leaseUntil: sql`now() - interval '1 second'` }).where(eq(oneTreeSwitches.projectId, ws.projectId));
export const failing = (before: () => Promise<unknown> = async () => undefined) => async () => {
  await before();
  throw new Error('the database went away');
};

/** The process stops after the version landed and before the flag was stored: nothing cleans up behind it. */
export async function stoppedBeforeTheFlag(ws: OneTreeWorkspace): Promise<void> {
  const died = spyOn(undo, 'undoSwitch').mockRejectedValue(new Error('the process stopped'));
  try {
    await refusalOf(switchToOneTree(ws.projectId, failing()));
  } finally {
    died.mockRestore();
  }
  expect(await configFiles(ws.projectId)).toEqual({ ...CONFIG, ...MOVED });
  expect((await flagsOf(ws.projectId)).config_one_tree).toBeUndefined();
}

export async function expectUndone(ws: OneTreeWorkspace, config: Record<string, string> = CONFIG): Promise<void> {
  expect(await configFiles(ws.projectId)).toEqual(config);
  expect(driveFiles(ws, '/Memory')).toEqual({});
  expect((await flagsOf(ws.projectId)).config_one_tree).toBeUndefined();
  expect(await switchRow(ws)).toBeNull();
}
