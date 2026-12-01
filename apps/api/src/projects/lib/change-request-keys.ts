/** The keys of one merge's reactions (KRTX-5211): its trigger runs and the origin session's notice. */

/** The fire key of a change-request run: one merge reaches one trigger once, however often the hook is retried. */
export function changeRequestFireKey(projectId: string, slug: string, crId: string): string {
  return `trigger:change_request:${projectId}:${slug}:${crId}`;
}

/** The notice key of one merge: a run that queued it into a session is that session's one notice. */
export function mergeNoticeKey(crId: string): string {
  return `cr-merged:${crId}`;
}
