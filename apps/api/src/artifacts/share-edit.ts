// Who may edit an artifact through its share (`edit_user_ids`), apart from Files.
// Pure: service.ts adds the view check and refuses session-bound credentials.

/** The editors a share keeps: only people it is still shared with, once each. */
export function editorsWithin(editors: readonly string[], shared: readonly string[]): string[] {
  const keep = new Set(shared.map((id) => id.toLowerCase()));
  return [...new Set(editors.filter((id) => keep.has(id.toLowerCase())))];
}

/**
 * A private artifact names the person as an editor it is shared with. Never its creator: the
 * creator writes only as Files lets them. Postgres answers uuids in lower case; a caller may not.
 */
export function namedEditor(
  row: { visibility: string; sharedWithUserIds: readonly string[]; editUserIds: readonly string[]; createdByUserId?: string | null },
  userId: string,
): boolean {
  if (row.visibility !== 'private') return false;
  const id = userId.toLowerCase();
  if (row.createdByUserId && row.createdByUserId.toLowerCase() === id) return false;
  const named = (ids: readonly string[]) => ids.some((x) => x.toLowerCase() === id);
  return named(row.editUserIds) && named(row.sharedWithUserIds);
}

export type EditGrantRefusal = { status: 400 | 403; code: 'feature_disabled' | 'self_edit_grant' | 'edit_grant_needs_files_write'; message: string };

/**
 * May the caller name these editors? Only new editors need a right: removing one always passes.
 * - The share-to-edit is part of `artifact_feature_flag`: off, no editor is added.
 * - Nobody names themselves or the creator: an edit share never widens its granter's own rights.
 * - The granter must hold write access to the artifact's path in Files: a share passes on only
 *   what its granter has.
 */
export function editGrantRefusal(input: {
  added: readonly string[];
  callerId: string;
  creatorId: string;
  flagOn: boolean;
  callerFilesWrite: boolean;
}): EditGrantRefusal | null {
  if (input.added.length === 0) return null;
  if (!input.flagOn) {
    return { status: 403, code: 'feature_disabled', message: 'Sharing an artifact to edit needs the Artifact editors feature' };
  }
  const self = new Set([input.callerId.toLowerCase(), input.creatorId.toLowerCase()]);
  if (input.added.some((id) => self.has(id.toLowerCase()))) {
    return { status: 400, code: 'self_edit_grant', message: 'You cannot share an artifact to edit with yourself or its creator' };
  }
  if (!input.callerFilesWrite) {
    return { status: 403, code: 'edit_grant_needs_files_write', message: 'To let someone edit, you need write access to its folder in Files' };
  }
  return null;
}
