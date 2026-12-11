// Who may edit an artifact through its share (`edit_user_ids`), apart from Files.
// Pure: service.ts adds the view check and refuses session-bound credentials.

/** The editors a share keeps: only people it is still shared with, once each. */
export function editorsWithin(editors: readonly string[], shared: readonly string[]): string[] {
  const keep = new Set(shared.map((id) => id.toLowerCase()));
  return [...new Set(editors.filter((id) => keep.has(id.toLowerCase())))];
}

/** A private artifact names the person as an editor it is shared with. Postgres answers uuids in lower case; a caller may not. */
export function namedEditor(
  row: { visibility: string; sharedWithUserIds: readonly string[]; editUserIds: readonly string[] },
  userId: string,
): boolean {
  if (row.visibility !== 'private') return false;
  const id = userId.toLowerCase();
  const named = (ids: readonly string[]) => ids.some((x) => x.toLowerCase() === id);
  return named(row.editUserIds) && named(row.sharedWithUserIds);
}
