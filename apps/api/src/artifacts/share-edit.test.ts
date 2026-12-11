import { describe, expect, test } from 'bun:test';
import { editGrantRefusal, editorsWithin, namedEditor } from './share-edit';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';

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

describe('namedEditor and the creator', () => {
  test('the creator never edits through the share: only as Files lets them', () => {
    const row = { visibility: 'private', sharedWithUserIds: [A, C], editUserIds: [A, C], createdByUserId: C };
    expect(namedEditor(row, C)).toBe(false);
    expect(namedEditor(row, C.toUpperCase())).toBe(false);
    expect(namedEditor(row, A)).toBe(true);
  });
});

describe('editGrantRefusal', () => {
  const ok = { added: [B], callerId: A, creatorId: A, flagOn: true, callerFilesWrite: true };
  test('the creator with write access in Files adds an editor', () => {
    expect(editGrantRefusal(ok)).toBeNull();
  });
  test('removing editors (none added) always passes, even without the flag or Files write', () => {
    expect(editGrantRefusal({ ...ok, added: [], flagOn: false, callerFilesWrite: false })).toBeNull();
  });
  test('flag off: a new editor is refused (403 feature_disabled)', () => {
    expect(editGrantRefusal({ ...ok, flagOn: false })).toMatchObject({ status: 403, code: 'feature_disabled' });
  });
  test('a granter who can only read the path in Files cannot grant edit (403)', () => {
    expect(editGrantRefusal({ ...ok, callerFilesWrite: false })).toMatchObject({ status: 403, code: 'edit_grant_needs_files_write' });
  });
  test('nobody names themselves or the creator (400), in any letter case, even with Files write', () => {
    expect(editGrantRefusal({ ...ok, added: [A] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    expect(editGrantRefusal({ ...ok, added: [A.toUpperCase()] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    // A manager (not the creator) names themselves.
    expect(editGrantRefusal({ ...ok, callerId: B, added: [B] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
    // A manager names the creator.
    expect(editGrantRefusal({ ...ok, callerId: B, added: [A] })).toMatchObject({ status: 400, code: 'self_edit_grant' });
  });
});
