import { afterEach, expect, test } from 'bun:test';
import { FakeVolume } from '../__tests__/helpers/memory-fake-volume';
import type { DriveRow } from '../drives/service';
import { searchStores, type StoreLayer } from './stores';
import { setVolumeOpsForTests } from './volume-ops';

afterEach(() => setVolumeOpsForTests(null));

for (const versioned of [true, false]) {
  test(`search observes equal-size mounted edits with unchanged mtime (${versioned ? 'versioned' : 'unversioned'})`, async () => {
    const volume = new FakeVolume();
    const layer: StoreLayer = {
      store: 'workspace', agent: null, personal: 'none', key: 'company', scope: 'company', name: 'Wiki',
      drive: { driveId: `search-freshness-${versioned}` } as DriveRow, projectId: 'demo', spaceId: null,
      root: '/Project/Memory', skip: [], agentFolder: null, canWrite: true, readOnly: false, isDefault: false,
    };
    if (versioned) {
      const list = volume.list.bind(volume);
      volume.list = async (drive, folder) => (await list(drive, folder)).map((entry) => ({
        ...entry, version: volume.files.get(entry.path)?.version,
      }));
    }
    setVolumeOpsForTests(volume);
    const path = `${layer.root}/canary.md`;
    volume.put(path, '# Canary\n\ncanary-visible');
    const original = volume.files.get(path)!;
    expect((await searchStores([layer], 'canary')).hits[0]?.snippet).toBe('canary-visible');
    volume.put(path, '# Canary\n\ncanary-updated');
    volume.files.get(path)!.mtime = original.mtime;
    expect((await searchStores([layer], 'canary')).hits[0]?.snippet).toBe('canary-updated');
    expect((await searchStores([layer], 'canary-updated')).hits).toHaveLength(1);
    expect((await searchStores([layer], 'canary-visible')).hits).toHaveLength(0);
  });
}
