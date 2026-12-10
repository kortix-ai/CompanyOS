/**
 * The fixed config folders of a workspace and the folder a config path is in
 * (Config Volume Plan P3.2). Pure and free of imports, so the path access rule
 * (iam/path-access.ts) and the config path classes
 * (projects/config-source/config-paths.ts, which re-exports these names) read
 * one list.
 */

/**
 * The fixed config folders, from the repository root, with no trailing
 * slash. Every file under one is config, and so is a file named as one. The
 * right to write in each is keyed by this list (`CONFIG_FOLDER_WRITE` in
 * iam/path-access.ts): a folder added here does not compile until it has its
 * right there.
 */
export const CONFIG_FOLDERS = [
  'agents',
  'skills',
  'workflows',
  'tools',
  'evals',
  'prompts',
  'commands',
  'connectors',
  'triggers',
  'harnesses/opencode',
  '.kortix/opencode',
] as const;

/** One fixed config folder of {@link CONFIG_FOLDERS}. */
export type ConfigFolder = (typeof CONFIG_FOLDERS)[number];

/**
 * The repository-relative form of `path`: leading `/` and `./` removed.
 * Null for a path that names no file (`''`, `'/'`) or climbs (`..`).
 */
export function configRelativePath(path: string): string | null {
  const trimmed = path.replace(/^(?:\.?\/)+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  if (trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return trimmed;
}

/**
 * The fixed config folder `path` is in, or that `path` names itself (a file
 * named `agents` stands where the agents folder is); null for any other path.
 */
export function configFolderOf(path: string): ConfigFolder | null {
  const p = configRelativePath(path);
  if (!p) return null;
  return CONFIG_FOLDERS.find((folder) => p === folder || p.startsWith(`${folder}/`)) ?? null;
}
