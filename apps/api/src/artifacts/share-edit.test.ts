import { describe, expect, test } from 'bun:test';
import { editorsWithin, namedEditor } from './share-edit';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('editorsWithin', () => {
  test('keeps only people the artifact is shared with, once each', () => {
    expect(editorsWithin([A, B, A], [A])).toEqual([A]);
    expect(editorsWithin([A.toUpperCase()], [A])).toEqual([A.toUpperCase()]);
    expect(editorsWithin([A], [])).toEqual([]);
  });
});

describe('namedEditor', () => {
  const row = { visibility: 'private', sharedWithUserIds: [A, B], editUserIds: [A] };
  test('a person shared with to edit may edit; a viewer may not', () => {
    expect(namedEditor(row, A)).toBe(true);
    expect(namedEditor(row, A.toUpperCase())).toBe(true);
    expect(namedEditor(row, B)).toBe(false);
  });
  test('never once the share is gone or the artifact is not private', () => {
    expect(namedEditor({ ...row, sharedWithUserIds: [B] }, A)).toBe(false);
    expect(namedEditor({ ...row, visibility: 'project' }, A)).toBe(false);
  });
});
