/**
 * A connector sync's result as the person who asked for it may read it.
 *
 * The sync parses the whole config, so an error can name an entry of any
 * file and quote it. With `path_access` on, the errors of the files closed to
 * the caller become one line that says a file holds an error, and an error of
 * the config as a whole (an import that does not resolve) says no more than
 * that. Flag off, or a caller nothing is closed to: every error, as before.
 */
import type { Actor } from '../iam/actor';
import { unreadConfigOf } from '../projects/surface';
import type { SyncResult } from './sync';

/** One line for every error of the files closed to the caller, under the slug of no entry. */
const CLOSED_ERRORS = { slug: '(config)', error: 'A config file that is not shared with you holds an error. A workspace admin sees it in the config issues.' };

export async function readableSync(sync: SyncResult, projectId: string, caller: () => Promise<Actor | null | undefined>): Promise<SyncResult> {
  const named = { ...sync, errors: sync.errors.map(({ slug, error }) => ({ slug, error })) };
  // Nothing to close: most syncs.
  if (!sync.errors.some((e) => e.file !== undefined || e.slug === '(manifest)')) return named;
  const actor = await caller();
  const unread = actor ? await unreadConfigOf(actor, projectId) : null;
  if (!unread) return named;
  const closed = (e: SyncResult['errors'][number]) => (e.file === undefined ? e.slug === '(manifest)' : unread.file(e.file));
  const shown = sync.errors.filter((e) => !closed(e)).map(({ slug, error }) => ({ slug, error }));
  return { ...sync, errors: shown.length < sync.errors.length ? [...shown, CLOSED_ERRORS] : shown };
}
