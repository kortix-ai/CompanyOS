import { expect, test } from 'bun:test';

import { sessionPathOfDriveFile } from '../../internal/files/session-drive-files';
import { driveLinkOf } from './drive-link';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const other = 'aaaaaaaa-0000-4000-8000-000000000009';
const at = (query: string, personal: string | null = '/Users/ana') => driveLinkOf(`/workspaces/${pid}/drive${query}`, pid, personal);

test('a Drive link names its file or its folder', () => {
  expect(at('?path=Company/Plans&file=launch+plan.pdf')).toEqual({ kind: 'file', path: '/Company/Plans/launch plan.pdf' });
  expect(at('?file=readme.md')).toEqual({ kind: 'file', path: '/readme.md' });
  expect(at('?path=Agents/writer')).toEqual({ kind: 'folder', path: '/Agents/writer' });
  expect(at('')).toEqual({ kind: 'folder', path: '/' });
  expect(driveLinkOf(`https://kortix.com/de/workspaces/${pid}/drive?path=Company`, pid, null)).toEqual({ kind: 'folder', path: '/Company' });
});

test('~ is the own folder of the person; unknown, the link keeps its page', () => {
  expect(at('?path=~/Memory&file=a.md')).toEqual({ kind: 'file', path: '/Users/ana/Memory/a.md' });
  expect(at('?path=~', null)).toBeNull();
});

test('another workspace, site or view of Drive keeps its page', () => {
  expect(driveLinkOf(`/workspaces/${other}/drive`, pid, null)).toBeNull();
  expect(driveLinkOf(`https://example.com/workspaces/${pid}/drive`, pid, null)).toBeNull();
  for (const query of ['?source=repo', '?path=../x', '?path=Company&file=..', '?file=a%2Fb']) expect(at(query)).toBeNull();
});

test('a session reads a Drive file under the folder that holds it', () => {
  const mounts = [
    { driveId: 'd', mountPath: '/drives/me', subdir: '/Users/ana' },
    { driveId: 'd', mountPath: '/drives/company', subdir: '/Company/' },
  ];
  expect(sessionPathOfDriveFile('/Company/Plans/a.pdf', mounts)).toBe('/drives/company/Plans/a.pdf');
  expect(sessionPathOfDriveFile('/Users/ana/a.pdf', mounts)).toBe('/drives/me/a.pdf');
  expect(sessionPathOfDriveFile('/Users/anabel/a.pdf', mounts)).toBeNull();
  expect(sessionPathOfDriveFile('/a.pdf', [{ driveId: 'd', mountPath: '/drives/all', subdir: '/' }])).toBe('/drives/all/a.pdf');
});
