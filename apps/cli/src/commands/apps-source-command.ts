import { emitJson, fail, takeFlagBool } from '../command-helpers.ts';
import { loadManifestApps, type ContextOptions } from './apps-deploy.ts';
import { appSourcePath, projectFolderMountFor } from './apps-source.ts';

/** A slug names one folder: no separator and no dot segment. */
function isAppSlug(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..');
}

/**
 * `kortix apps source [<slug>] [--json]`: print the folder that holds an App's
 * source. The path is the manifest block's `path` (default `apps/<slug>`),
 * mapped by `appSourcePath`. With no slug: the folder that holds every App.
 */
export async function sourceCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  takeFlagBool(rest, ['--json']);
  const slug = rest.find((value) => !value.startsWith('-'));
  if (slug !== undefined && !isAppSlug(slug)) return fail(`"${slug}" is not an App slug`);
  const folder = await projectFolderMountFor(options);
  if (folder === undefined) return 1;
  const manifest = loadManifestApps(process.cwd());
  const root = manifest?.root ?? process.cwd();
  const declared = slug === undefined ? undefined : manifest?.blocks[slug]?.path;
  const path = appSourcePath(root, slug === undefined ? 'apps' : declared ?? `apps/${slug}`, folder);
  const onDrive = folder !== null && path.startsWith(`${folder.mountPath}/`);
  if (json) {
    emitJson({ slug: slug ?? null, path, location: onDrive ? 'drive' : 'checkout', read_only: onDrive && folder.readOnly });
    return 0;
  }
  if (onDrive && folder.readOnly) process.stderr.write(`note: ${folder.mountPath} is read-only in this session\n`);
  process.stdout.write(`${path}\n`);
  return 0;
}
