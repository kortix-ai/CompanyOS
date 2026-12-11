/**
 * The `manifest_path` a request body writes (`manifest_path`, or the legacy
 * `manifestPath`), for every route that writes it: the create routes and the
 * settings update. It is checked by `manifestPathRefusal`
 * (shared/config-folders.ts).
 */
import { configRelativePath, manifestPathRefusal } from '../../shared/config-folders';
import { normalizeString } from './serializers';

/** The code of the 400 for a `manifest_path` the routes refuse. */
export const MANIFEST_PATH_INVALID = 'manifest_path_invalid';

/**
 * `path`: the manifest path to store (a leading `./` removed), or null when
 * the body names none (absent, or blank). Else the 400 body: the one-line
 * reason and {@link MANIFEST_PATH_INVALID}.
 */
export function manifestPathInput(body: Record<string, unknown>): { path: string | null } | { error: string; code: typeof MANIFEST_PATH_INVALID } {
  const value = normalizeString(body.manifest_path ?? body.manifestPath);
  if (value === null) return { path: null };
  const reason = manifestPathRefusal(value);
  return reason ? { error: reason, code: MANIFEST_PATH_INVALID } : { path: configRelativePath(value) ?? value };
}
