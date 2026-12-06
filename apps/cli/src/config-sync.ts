/**
 * The local copy of a workspace's config for `kortix config` (Config Volume
 * Plan P4.7), on a workspace served from its config volume: a folder of the
 * config files and `.kortix/config-state.json`, the version they were pulled at and
 * the sha256 each file had then. A push sends only the files whose hash
 * changed since, and removes the files that are gone.
 *
 * Never part of the scan: the CLI's own files (this state and an older CLI's
 * `.kortix/link.json`), a `.git` folder at any depth (a repository's
 * internals), and `*.mine` files (a local edit kept aside after a conflict).
 * Every other file under `.kortix/` is config, such as `.kortix/opencode/`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const STATE_DIR = '.kortix';
export const STATE_FILE = 'config-state.json';
export const MINE_SUFFIX = '.mine';

/** What `.kortix/config-state.json` holds. */
export interface ConfigState {
  workspace_id: string;
  /** The version the files were pulled or pushed at: the `base` of the next push. */
  version: string;
  /** The sha256 (hex) of each file at `version`, by repository path. */
  files: Record<string, string>;
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const statePath = (dir: string) => join(dir, STATE_DIR, STATE_FILE);

export function readState(dir: string): ConfigState | null {
  const path = statePath(dir);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConfigState>;
  if (typeof raw.workspace_id !== 'string' || typeof raw.version !== 'string' || typeof raw.files !== 'object' || raw.files === null) {
    throw new Error(`${path} is not a kortix config state file. Pull into an empty folder.`);
  }
  return raw as ConfigState;
}

export function writeState(dir: string, state: ConfigState): void {
  mkdirSync(join(dir, STATE_DIR), { recursive: true });
  const sorted = Object.fromEntries(Object.entries(state.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  writeFileSync(statePath(dir), `${JSON.stringify({ ...state, files: sorted }, null, 2)}\n`);
}

/** The CLI's own files in a local copy, never config. */
const CLI_FILES = new Set([`${STATE_DIR}/${STATE_FILE}`, `${STATE_DIR}/link.json`]);

/** Every file of the local copy: repository path → sha256. */
export function scanLocal(dir: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name === '.git') continue;
        walk(full);
      } else if (entry.isFile() && !rel.endsWith(MINE_SUFFIX) && !CLI_FILES.has(rel)) {
        found.set(rel, sha256(readFileSync(full)));
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

/** What changed locally since `state`: written (new or edited) and removed paths, each sorted. */
export function localChanges(state: ConfigState, local: Map<string, string>): { written: string[]; removed: string[] } {
  const written = [...local].filter(([path, hash]) => state.files[path] !== hash).map(([path]) => path).sort();
  const removed = Object.keys(state.files).filter((path) => !local.has(path)).sort();
  return { written, removed };
}

/** Write `bytes` at repository path `path` under `dir`, making its folders. */
export function writeLocal(dir: string, path: string, bytes: Uint8Array): void {
  const full = join(dir, ...path.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  if (existsSync(full) && statSync(full).isDirectory()) throw new Error(`${path} is a folder here; the config holds a file there.`);
  writeFileSync(full, bytes);
}

export function readLocal(dir: string, path: string): Uint8Array {
  return readFileSync(join(dir, ...path.split('/')));
}

export function removeLocal(dir: string, path: string): void {
  rmSync(join(dir, ...path.split('/')), { force: true });
}

/** Keep the local file at `path` aside as `path.mine`; nothing when there is none. */
export function keepMine(dir: string, path: string): boolean {
  const full = join(dir, ...path.split('/'));
  if (!existsSync(full) || statSync(full).isDirectory()) return false;
  writeFileSync(`${full}${MINE_SUFFIX}`, readFileSync(full));
  return true;
}
