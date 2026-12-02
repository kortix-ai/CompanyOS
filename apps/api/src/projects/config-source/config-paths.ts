/**
 * What a config path is (Config Volume Plan P3.2): the files of a workspace
 * repository that move to its config volume. Every other file is workspace
 * content, which plan task P6.1 moves to the Drive, so the two sets cover the
 * repository with no overlap.
 *
 * A config path is one of these, matched case-sensitively from the repository
 * root (git paths are case-sensitive, and so is every config reader):
 * - the manifest: `kortix.yaml`, `kortix.yml`, and the legacy `kortix.toml`,
 *   or the same three names of a custom `manifest_path` stem;
 * - `AGENTS.md` and `CLAUDE.md` at the root;
 * - everything under `agents/`, `skills/`, `workflows/`, `tools/`, `evals/`,
 *   `prompts/`, `commands/`, `connectors/`, `triggers/`;
 * - everything under the legacy harness folders `harnesses/opencode/` and
 *   `.kortix/opencode/` (the legacy manifest conversion reads them);
 * - a `.yaml` / `.yml` file at the root (an import of the manifest);
 * - a Dockerfile anywhere: base name `Dockerfile`, `Dockerfile.<x>` or `<x>.Dockerfile`;
 * - a file the manifest names, or a file under a folder it names
 *   ({@link configReferences}): imported yaml, a `prompt_file`, a skill
 *   folder, a tool module, an environment's `dockerfile`, a connector `spec`,
 *   an eval suite's `config` and dataset folders.
 *
 * Never a config path, whatever matches above: anything under `memory/`
 * (agent memory) and anything under `apps/<slug>/` (app source).
 *
 * Measured 2026-12-02 against the readers recorded under the lint rule
 * `kortix-api/git-config-read` and the config release tree
 * (`config-releases/release-tree.ts`). Known reads outside this set:
 * - the file browser, search, raw download and history routes read any path a
 *   person names (workspace content, not config);
 * - an agent release also ships the files a tool module imports and the files
 *   a skill's markdown links to by a relative path, anywhere in the repository;
 *   they are not config paths unless a rule above matches them.
 */
import { safeRepoPath } from '@kortix/manifest-schema';

const CONFIG_FOLDERS = [
  'agents/',
  'skills/',
  'workflows/',
  'tools/',
  'evals/',
  'prompts/',
  'commands/',
  'connectors/',
  'triggers/',
  'harnesses/opencode/',
  '.kortix/opencode/',
];

const ROOT_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Files and folders the manifest names, as repository-relative paths. */
export interface ConfigReferences {
  files: ReadonlySet<string>;
  /** Folder paths with no trailing slash: every file under one is config. */
  folders: readonly string[];
}

export const NO_CONFIG_REFERENCES: ConfigReferences = { files: new Set(), folders: [] };

/**
 * The repository-relative form of `path`: leading `/` and `./` removed.
 * Null for a path that names no file (`''`, `'/'`) or climbs (`..`).
 */
function relative(path: string): string | null {
  const trimmed = path.replace(/^(?:\.?\/)+/, '');
  if (!trimmed || trimmed.endsWith('/')) return null;
  if (trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return trimmed;
}

/** The manifest names of a `manifest_path` stem: `<stem>.yaml`, `<stem>.yml`, `<stem>.toml`. */
function manifestNames(manifestPath: string | null | undefined): string[] {
  const stem = (relative(manifestPath?.trim() || 'kortix.yaml') ?? 'kortix.yaml').replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`, `${stem}.toml`];
}

function isDockerfile(base: string): boolean {
  return base === 'Dockerfile' || base.startsWith('Dockerfile.') || (base.endsWith('.Dockerfile') && base.length > '.Dockerfile'.length);
}

/**
 * True when `path` is a config path of a workspace whose manifest lives at
 * `manifestPath` (default `kortix.yaml`) and names `references`.
 */
export function isConfigPath(
  path: string,
  rules: { manifestPath?: string | null; references?: ConfigReferences } = {},
): boolean {
  const p = relative(path);
  if (!p) return false;
  if (p.startsWith('memory/')) return false;
  // apps/<slug>/<file>: an app's source. A file directly in apps/ is not an app's.
  if (p.startsWith('apps/') && p.split('/').length >= 3) return false;
  if (ROOT_FILES.has(p)) return true;
  if (manifestNames(rules.manifestPath).includes(p)) return true;
  if (CONFIG_FOLDERS.some((folder) => p.startsWith(folder))) return true;
  if (!p.includes('/') && /\.ya?ml$/i.test(p)) return true;
  if (isDockerfile(p.slice(p.lastIndexOf('/') + 1))) return true;
  const refs = rules.references ?? NO_CONFIG_REFERENCES;
  return refs.files.has(p) || refs.folders.some((folder) => p.startsWith(`${folder}/`));
}

function table(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The values of a map (`agents`, `skills`, `tools` …); nothing for any other shape. */
const values = (value: unknown): unknown[] => Object.values(table(value) ?? {});
/** The entries of a list (`connectors`, eval `datasets`); nothing for any other shape. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * The files and folders a merged manifest document names (`raw`, imports
 * resolved), plus the imported files themselves (`importFiles`). A value that
 * is not a safe repository path (absolute, `..`, a URL) names nothing.
 */
export function configReferences(raw: Record<string, unknown>, importFiles: readonly string[] = []): ConfigReferences {
  const files = new Set<string>();
  const folders = new Set<string>();
  const file = (value: unknown) => {
    const safe = safeRepoPath(typeof value === 'string' ? value.replace(/^\.\//, '') : value);
    if (safe) files.add(safe);
  };
  const folder = (value: unknown) => {
    const safe = safeRepoPath(typeof value === 'string' ? value.replace(/^\.\//, '') : value);
    if (safe) folders.add(safe);
  };
  for (const path of importFiles) file(path);
  for (const key of ['agents', 'commands']) for (const entry of values(raw[key])) file(table(entry)?.prompt_file);
  for (const value of values(raw.skills)) folder(value);
  for (const value of values(raw.tools)) file(value);
  for (const entry of values(raw.environments)) file(table(entry)?.dockerfile);
  for (const entry of list(raw.connectors)) {
    const spec = table(entry)?.spec;
    if (typeof spec === 'string' && !/^[a-z][a-z0-9+.-]*:/i.test(spec)) file(spec);
  }
  for (const suite of values(raw.evals)) {
    const t = table(suite);
    if (!t) continue;
    file(t.config);
    for (const key of ['datasets', 'tasks']) {
      const sources = typeof t[key] === 'string' ? [t[key]] : list(t[key]);
      for (const source of sources) folder(typeof source === 'string' ? source : table(source)?.path);
    }
  }
  return { files, folders: [...folders] };
}
