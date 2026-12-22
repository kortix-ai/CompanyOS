/**
 * GitHub sync: storage that refuses a `/Project` write (projects/repo-sync/folder-side.ts).
 *
 * A file the sync leaves out stays out until it changes on one side. So only a
 * refusal of the path itself may leave a file out: a folder at the path or a
 * file above it. A busy volume (a moving head, every writer slot taken, a code
 * this API does not know) answers a write that can land later: the file waits
 * for the next pass, and nobody has to copy it by hand.
 */
import { describe, expect, test } from 'bun:test';
import { platinum } from './helpers/config-import';
import { folderFiles, heldOf, installRepoSyncSuite, settle, syncedWorkspace } from './helpers/repo-sync';

installRepoSyncSuite('integration-repo-sync-storage-refusals.test.ts');

const PAGE = 'docs/new-folder/page.md';

describe('GitHub sync: a refused /Project write', () => {
  for (const code of ['head_moved', 'sharedfs_writers_full', 'volume_busy', 'a_code_storage_added_later']) {
    test(`a write that storage refuses once with 409 ${code} lands on a later pass`, async () => {
      const ws = await syncedWorkspace();
      await settle();
      platinum.refusedWrites.set(`/Project/${PAGE}`, { status: 409, code, times: 1 });
      await ws.repo.push({ [PAGE]: '# New page\n' });
      await settle();
      expect(platinum.refusedWrites.get(`/Project/${PAGE}`)!.times).toBe(0);
      expect((await folderFiles(ws.projectId))[PAGE]).toBe('# New page\n');
      expect(await heldOf(ws.projectId)).toEqual({});
    });
  }

  for (const refusal of [{ status: 409, code: 'is_a_directory' }, { status: 409, code: 'not_a_directory' }, { status: 400, code: 'invalid_path' }]) {
    test(`a write that storage refuses with ${refusal.status} ${refusal.code} stays out, named, and other files land`, async () => {
      const ws = await syncedWorkspace();
      await settle();
      platinum.refusedWrites.set(`/Project/${PAGE}`, { ...refusal, times: 99 });
      await ws.repo.push({ [PAGE]: '# New page\n', 'docs/other.md': '# Other\n' });
      await settle();
      const files = await folderFiles(ws.projectId);
      expect(files[PAGE]).toBeUndefined();
      expect(files['docs/other.md']).toBe('# Other\n');
      expect(await heldOf(ws.projectId)).toEqual({ [PAGE]: 'path_rejected' });
    });
  }
});
