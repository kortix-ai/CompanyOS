import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

import { emitJson, fail, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { resolveLocalManifest } from '../manifest.ts';
import { loadManifestApps, type ContextOptions } from './apps-deploy.ts';
import { appSourcePath, projectFolderMountFor } from './apps-source.ts';

/** A slug names one folder: no separator and no dot segment. */
function isAppSlug(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes('..');
}

/** The repository root: the nearest directory at or above `from` that holds a kortix.yaml, else one that holds `.git`. */
export function findRepoRoot(from: string): string | null {
  let withGit: string | null = null;
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (resolveLocalManifest(dir)) return dir;
    if (!withGit && existsSync(join(dir, '.git'))) withGit = dir;
    if (dirname(dir) === dir) return withGit;
  }
}

interface Source {
  path: string;
  onDrive: boolean;
  readOnly: boolean;
}

/** The folder of one App (or, with no slug, of every App): the manifest block's `path` (default `apps/<slug>`) mapped by the rule in apps-source.ts. */
async function locate(slug: string | undefined, options: ContextOptions): Promise<Source | number> {
  if (slug !== undefined && !isAppSlug(slug)) return fail(`"${slug}" is not an App slug`);
  const root = findRepoRoot(process.cwd());
  if (!root) return fail('No kortix.yaml and no git checkout above this directory. Run the command inside the workspace repository.');
  const folder = await projectFolderMountFor(options);
  if (folder === undefined) return 1;
  const declared = slug === undefined ? undefined : loadManifestApps(root)?.blocks[slug]?.path;
  const path = appSourcePath(root, slug === undefined ? 'apps' : declared ?? `apps/${slug}`, folder);
  return { path, onDrive: folder !== null, readOnly: Boolean(folder?.readOnly) };
}

/**
 * `kortix apps source [<slug>] [--json]`: print the folder that holds an App's
 * source (apps-source.ts). With no slug: the folder that holds every App.
 */
export async function sourceCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  takeFlagBool(rest, ['--json']);
  const slug = rest.find((value) => !value.startsWith('-'));
  const source = await locate(slug, options);
  if (typeof source === 'number') return source;
  if (json) {
    emitJson({ slug: slug ?? null, path: source.path, location: source.onDrive ? 'drive' : 'checkout', read_only: source.readOnly });
    return 0;
  }
  if (source.readOnly) process.stderr.write('note: the project folder is read-only in this session\n');
  process.stdout.write(`${source.path}\n`);
  return 0;
}

/** Where `stage` builds by default: under /workspace when the box has it, else the temp directory. */
function stageRoot(): string {
  return existsSync('/workspace') ? '/workspace/.kortix/build' : join(tmpdir(), 'kortix-build');
}

const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);

/** Copy `from` into `to` without node_modules and .git; `to` keeps its own node_modules and loses every other file the source no longer has. */
function sync(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(to)) if (name !== 'node_modules') rmSync(join(to, name), { recursive: true, force: true });
  cpSync(from, to, { recursive: true, filter: (path) => !/(^|[\\/])(node_modules|\.git)$/.test(path) });
}

/**
 * `kortix apps stage <slug> [--to <dir>] [--json]`: print the folder to
 * install dependencies and build in. In the checkout that is the source
 * folder. With the project folder mounted it is a scratch copy of the Drive
 * source, so `node_modules` and build output never land in the shared,
 * size-capped mount. Run it again after every edit: it replaces the copy and
 * keeps the scratch `node_modules`. Works when the mount is read-only.
 */
export async function stageCommand(rest: string[], options: ContextOptions, json: boolean): Promise<number> {
  takeFlagBool(rest, ['--json']);
  const to = takeFlagValue(rest, ['--to']);
  const slug = rest.find((value) => !value.startsWith('-'));
  if (!slug) return fail('stage needs an App slug: kortix apps stage <slug> [--to <dir>]');
  const source = await locate(slug, options);
  if (typeof source === 'number') return source;
  let path = source.path;
  if (source.onDrive) {
    if (!existsSync(source.path) || !statSync(source.path).isDirectory()) return fail(`The source folder ${source.path} does not exist.`);
    path = resolve(to ?? join(stageRoot(), slug));
    const from = resolve(source.path);
    if (inside(from, path) || inside(path, from)) return fail(`The scratch folder ${path} and the source folder ${from} overlap. Pick another --to.`);
    sync(from, path);
  }
  if (json) emitJson({ slug, source: source.path, path, location: source.onDrive ? 'scratch' : 'checkout' });
  else process.stdout.write(`${path}\n`);
  return 0;
}
