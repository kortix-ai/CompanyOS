/**
 * What a config path is (Config Volume Plan P3.2): the files of a workspace
 * repository that move to its config volume. Every other file is workspace
 * content, which plan task P6.1 moves to the Drive.
 *
 * The rule: a path a config reader needs is a config path. Each path has one
 * class ({@link ConfigPathClass}), matched case-sensitively from the
 * repository root (git paths are case-sensitive, and so is every reader):
 *
 * - `manifest`: the manifest names of the `manifest_path` stem (`.yaml`,
 *   `.yml`, legacy `.toml`), and the root `kortix.yaml` / `kortix.yml`, which
 *   the eval reader reads by name (`evals/config.ts` `readManifestEvals`).
 * - `convention`: the root `AGENTS.md` and `CLAUDE.md`, and every file under
 *   the fixed folders `agents/`, `skills/`, `workflows/`, `tools/`, `evals/`,
 *   `prompts/`, `commands/`, `connectors/`, `triggers/` and the legacy harness
 *   folders `harnesses/opencode/` and `.kortix/opencode/`, and a path that is
 *   one of those folder names itself (a file, symlink or gitlink).
 * - `reference`: a file, or every file under a folder, that the manifest or
 *   a row of the workspace names ({@link ConfigReferences}). The git half of
 *   the import (`git-import.ts`) collects them with each reader's own
 *   resolver: the merged manifest (imports, `prompt_file`, skill folders,
 *   tool modules, environment `dockerfile`, connector `spec`), the eval
 *   suites (`resolveSuite`), the legacy conversion (`config_dir`, the files
 *   it reads), a Postman `spec` (`resolvePostmanSource`) and the sandbox
 *   template rows (`dockerfile_path`).
 * - `closure`: a file the release builder lists for an agent of the manifest
 *   (`agentReleaseFiles`, `repo-agent` scope, every agent): a tool module's
 *   imports, the module-resolution files from its folder up to the root, a
 *   local pi package, and every path a skill's text files link to.
 *
 * `memory/` (agent memory) and `apps/<slug>/` (app source) are content. A
 * path there that has a class above is not dropped: {@link isContentPath}
 * names it, and the import refuses the workspace.
 */

import { posix } from 'node:path';
import { CONFIG_PATH_CONTROL_CHARACTER } from '@kortix/api-contract';
import { CONFIG_FOLDERS, type ConfigFolder, canonicalTreePath, configFolderOf, configRelativePath as relative } from '../../shared/config-folders';

/**
 * The fixed config folders ({@link CONFIG_FOLDERS}) and the folder a path is
 * in ({@link configFolderOf}) live in shared/config-folders.ts, so the path
 * access rule (iam/path-access.ts) reads the same list. Every file under one
 * is config, and so is a file named as one.
 */
export { CONFIG_FOLDERS, type ConfigFolder, configFolderOf };

const ROOT_FILES = new Set(['AGENTS.md', 'CLAUDE.md']);

/** Why a path is config. */
export type ConfigPathClass = 'manifest' | 'convention' | 'reference' | 'closure';

export const CONFIG_PATH_CLASSES: readonly ConfigPathClass[] = ['manifest', 'convention', 'reference', 'closure'];

/** Files and folders the manifest (or a row of the workspace) names, as repository-relative paths. */
export interface ConfigReferences {
  files: ReadonlySet<string>;
  /** Folder paths with no trailing slash: every file under one is config. */
  folders: readonly string[];
}

export const NO_CONFIG_REFERENCES: ConfigReferences = { files: new Set(), folders: [] };

export interface ConfigPathRules {
  /** The project's `manifest_path` (default `kortix.yaml`). */
  manifestPath?: string | null;
  references?: ConfigReferences;
  /** The files the release builder lists for any agent (`agentReleaseFiles`). */
  closure?: ReadonlySet<string>;
}

/** The manifest names: `<stem>.yaml`, `<stem>.yml`, `<stem>.toml` of `manifestPath`, and the root `kortix.yaml` / `kortix.yml`. */
function manifestNames(manifestPath: string | null | undefined): string[] {
  const stem = (relative(manifestPath?.trim() || 'kortix.yaml') ?? 'kortix.yaml').replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`, `${stem}.toml`, 'kortix.yaml', 'kortix.yml'];
}

/**
 * The paths a reader opens by name whatever the manifest says: the manifest
 * names and the fixed folders (no trailing slash). With the files and folders
 * the manifest references, these are the paths a symlink must not stand in
 * for (`git-import.ts`).
 */
export function fixedConfigPaths(manifestPath: string | null | undefined): string[] {
  return [...new Set([...manifestNames(manifestPath), ...CONFIG_FOLDERS])];
}

/**
 * The config paths by name alone, as {@link isConfigPath} decides them with
 * no references and no closure: `files`, the manifest names and the root
 * files that are not content, and the fixed folders' own paths (a file named
 * as a fixed folder is config, {@link configFolderOf}); `folders`, the fixed
 * folders with no trailing slash. Such a path is config exactly when `files`
 * holds it or it is under one of `folders`.
 */
export function configPathsByName(manifestPath: string | null | undefined): { files: string[]; folders: string[] } {
  return {
    files: [...new Set([...manifestNames(manifestPath), ...ROOT_FILES, ...CONFIG_FOLDERS])].filter((path) => !isContentPath(path)),
    folders: [...CONFIG_FOLDERS],
  };
}

/**
 * True for workspace content that a config reader must never need: anything
 * under `memory/`, and anything under `apps/<slug>/` (a file directly in
 * `apps/` is no app's).
 */
export function isContentPath(path: string): boolean {
  const p = relative(path);
  if (!p) return false;
  return p.startsWith('memory/') || (p.startsWith('apps/') && p.split('/').length >= 3);
}

/**
 * True for workspace content ({@link isContentPath}), or a folder whose every
 * path is content (`memory`, `apps/<slug>`), in any form (a leading `/` or
 * `./`, a trailing `/`). No config level opens it ({@link levelOpensPath}
 * says no to it too): the test of a view-mode session's config versions
 * (projects/routes/config-versions.ts).
 */
export function isWorkspaceContent(path: string): boolean {
  const p = canonicalTreePath(path);
  return isContentPath(p) || isContentPath(`${p}/child`);
}

/**
 * The class of `path` under `rules`, or null when no reader needs it. It does
 * not look at {@link isContentPath}: the caller decides what a content path
 * with a class means.
 */
export function configPathClass(path: string, rules: ConfigPathRules = {}): ConfigPathClass | null {
  const p = relative(path);
  if (!p) return null;
  if (manifestNames(rules.manifestPath).includes(p)) return 'manifest';
  // A path that IS a fixed folder's name (a file, symlink or gitlink named
  // `agents`, `skills`, …) is config too: it stands where a reader looks.
  if (ROOT_FILES.has(p) || configFolderOf(p) !== null) return 'convention';
  const refs = rules.references ?? NO_CONFIG_REFERENCES;
  if (refs.files.has(p) || refs.folders.some((folder) => p.startsWith(`${folder}/`))) return 'reference';
  if (rules.closure?.has(p)) return 'closure';
  return null;
}

/** True when `path` is a config path: it has a class and is not content. */
export function isConfigPath(path: string, rules: ConfigPathRules = {}): boolean {
  return !isContentPath(path) && configPathClass(path, rules) !== null;
}

/**
 * Whether a config level may open `path` to a reader without
 * `project.file.read` (a config grant, or the role rule of a member): a
 * config path under `rules` ({@link isConfigPath}, the test check 1 of the
 * config write path refuses a new path by), or a folder that holds config
 * paths only (a folder the manifest references). Every other path of the
 * config volume (`docs/open.md`, which the manifest does not name) is the
 * project folder's (`/Project`, where the project folder import copies every
 * path that is no config path), and so is workspace content: no level opens
 * it. `rules`: the served manifest's (`levelReadRules`,
 * lib/config-volume-head.ts). Any form of path (a leading `/` or `./`, a
 * trailing `/`). The one test of the Files tree (projects/config-tree.ts),
 * the raw file routes' gate and read scope (lib/http-project-access.ts,
 * lib/project-resources.ts) and every history read in view mode
 * (lib/workspace-git-access.ts `viewHistoryHides`).
 */
export function levelOpensPath(path: string, rules: ConfigPathRules): boolean {
  const p = canonicalTreePath(path);
  return p !== '' && (isConfigPath(p, rules) || isConfigPath(`${p}/child`, rules));
}

function table(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The entries of a list (`connectors`); nothing for any other shape. */
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A value that names no repository path: a URL, an `npm:` pin, any other `scheme:` value. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A repository path as a reference, `./` removed; null for a URL, an absolute path, `..`, or a path that names nothing. */
export function referencePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim().replace(/\/+$/, '');
  if (SCHEME.test(path) || path.startsWith('/')) return null;
  return relative(path);
}

/**
 * The repository path a file read opens for `value`, a manifest key's value:
 * {@link canonicalTreePath}, the one normalizer of both config stores (the
 * git store's `normalizeTreePath`, the config volume's `volumeReadPath`), so
 * `memory//job.yaml`, `./memory/job.yaml`, `memory/./job.yaml` and
 * `memory/job.yaml/` open `memory/job.yaml`. Space around it is trimmed, as
 * `safeRepoPath` (prompt files, tools) and the Dockerfile reader
 * (`sanitizeRelPath`) trim it. Null for a value no store opens: a URL or
 * other `scheme:` value, a leading `/`, a `..` segment ({@link isCanonicalPath}
 * refuses those when new: pi and the release builder resolve them).
 */
export function openedPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || SCHEME.test(trimmed) || trimmed.startsWith('/')) return null;
  const path = canonicalTreePath(trimmed);
  return path && !path.split('/').includes('..') ? path : null;
}

/**
 * True when `value` is a repository path written as every reader opens it,
 * so no reader opens another file than the one it names: from the
 * repository root, no space around it, no empty, `.` or `..` segment (no
 * `//`, leading `./`, `/./`, leading or trailing `/`), no `\`, no control
 * character, no percent-encoded byte, no `?` or `#`. With `folderSlash` (an
 * import: a folder import ends in `/`, manifest-schema `IMPORT_PATH_PATTERN`)
 * one trailing `/` is allowed. The rule of a `manifest_path`
 * (`manifestPathRefusal`, shared/config-folders.ts), plus what a URL decoder
 * (`%2F`) and the release builder (`?`, `#`: `resolveRelative`,
 * config-releases/release-tree.ts) read otherwise.
 */
export function isCanonicalPath(value: string, folderSlash = false): boolean {
  const body = folderSlash && value.endsWith('/') ? value.slice(0, -1) : value;
  return (
    body !== '' &&
    body === body.trim() &&
    body.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    !/[\\?#]|%[0-9a-f]{2}/i.test(body) &&
    !CONFIG_PATH_CONTROL_CHARACTER.test(body)
  );
}

/** A connector `spec` that is a repository path (not a URL), with its provider. */
export function repositorySpecs(raw: Record<string, unknown>): Array<{ provider: string | null; spec: string }> {
  return list(raw.connectors).flatMap((entry) => {
    const t = table(entry);
    const spec = referencePath(t?.spec);
    return spec ? [{ provider: typeof t?.provider === 'string' ? t.provider : null, spec }] : [];
  });
}

/**
 * The agents of a merged manifest document (`raw`) by the file each names as
 * its `prompt_file` (a repository path, as {@link configReferences} reads it):
 * file → agent names. That file is its agent's for the write decision (AD20,
 * AD28), wherever it lives.
 */
export function promptFileAgents(raw: Record<string, unknown>): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const [name, entry] of Object.entries(table(raw.agents) ?? {})) {
    const file = referencePath(table(entry)?.prompt_file);
    if (file) owners.set(file, [...(owners.get(file) ?? []), name]);
  }
  return owners;
}

/**
 * A repository path a manifest key names: the key (`commands.ship.prompt_file`,
 * a list entry by its `slug`: `connectors.crm.spec`), the path, and whether
 * it names a folder or may name one (a skill, a pi package, eval tasks).
 */
export interface ConfigReference {
  key: string;
  /** The path a file read opens ({@link openedPath}); for an `unresolved` command word, the word as written. */
  path: string;
  folder: boolean;
  /** The value as the manifest writes it (`memory//job.yaml`). */
  value: string;
  /** A command word the check cannot resolve to a path, that may reach workspace content ({@link commandReferences}). */
  unresolved?: true;
}

/** What a walked key names: a `file`, a `folder`, or `either` (a pi package source is a module file or a package folder). */
type WalkKind = 'file' | 'folder' | 'either';

/** One value a walked key holds: the key, the value as written, and what it names. */
type WalkVisit = (key: string, value: unknown, kind: WalkKind) => void;

/**
 * The one walk of every manifest key that names a repository file or
 * folder, in a merged manifest document (`raw`, imports resolved): the
 * imported files (`importFiles`, key `imports`), the `prompt_file` of agents
 * and commands, skill folders, tool modules, environment and template
 * `dockerfile`s, connector `spec`s, pi package sources of extensions (a
 * path, or `{ source }`), eval suite `config` files and `tasks` / `datasets`
 * folders, and a legacy manifest's OpenCode folder (`legacyOpencodeDir`).
 * A remote eval source (`git_url`) is a path in another repository: not
 * visited. The schema-driven test (config-paths.test.ts) fails when a
 * repository path field of the manifest schema is missing here.
 */
function walkManifest(raw: Record<string, unknown>, importFiles: readonly string[], legacyOpencodeDir: string | null, visit: WalkVisit): void {
  const entries = (value: unknown) => Object.entries(table(value) ?? {});
  /** A list's entries by name: the `slug`, else the index (a reorder keeps a slug's key). */
  const named = (value: unknown) => list(value).map((entry, index) => [typeof table(entry)?.slug === 'string' ? (table(entry)!.slug as string) : String(index), table(entry)] as const);
  for (const path of importFiles) visit('imports', path, 'file');
  for (const key of ['agents', 'commands']) for (const [name, entry] of entries(raw[key])) visit(`${key}.${name}.prompt_file`, table(entry)?.prompt_file, 'file');
  for (const [name, value] of entries(raw.skills)) visit(`skills.${name}`, value, 'folder');
  for (const [name, value] of entries(raw.tools)) visit(`tools.${name}`, value, 'file');
  for (const [name, entry] of entries(raw.environments)) visit(`environments.${name}.dockerfile`, table(entry)?.dockerfile, 'file');
  for (const [name, entry] of named(raw.connectors)) visit(`connectors.${name}.spec`, entry?.spec, 'file');
  for (const [name, entry] of entries(raw.extensions)) {
    const pi = table(entry)?.pi;
    visit(`extensions.${name}.pi`, table(pi) ? table(pi)!.source : pi, 'either');
  }
  for (const [name, entry] of entries(raw.evals)) {
    const suite = table(entry);
    visit(`evals.${name}.config`, suite?.config, 'file');
    for (const kind of ['tasks', 'datasets']) {
      const sources = typeof suite?.[kind] === 'string' ? [suite[kind]] : list(suite?.[kind]);
      for (const source of sources) if (!table(source)?.git_url) visit(`evals.${name}.${kind}`, table(source) ? table(source)!.path : source, 'folder');
    }
  }
  for (const [slug, entry] of named(raw.sandboxes)) visit(`sandboxes.${slug}.dockerfile`, entry?.dockerfile, 'file');
  for (const [slug, entry] of named(table(raw.sandbox)?.templates)) visit(`sandbox.templates.${slug}.dockerfile`, entry?.dockerfile, 'file');
  if (legacyOpencodeDir) visit('opencode.config_dir', legacyOpencodeDir, 'folder');
}

/**
 * Every repository path a merged manifest document (`raw`, imports resolved)
 * names ({@link walkManifest}), with the key that names it, the value as
 * written, and the path a file read opens for it ({@link openedPath}:
 * `memory//job.yaml` is recorded as `memory/job.yaml`). A value no store
 * opens (a URL, an `npm:` pin, a leading `/`, `..`) names nothing here.
 * The walk of {@link contentDeclarations}.
 */
export function manifestReferences(raw: Record<string, unknown>, importFiles: readonly string[] = [], legacyOpencodeDir: string | null = null): ConfigReference[] {
  const out: ConfigReference[] = [];
  walkManifest(raw, importFiles, legacyOpencodeDir, (key, value, kind) => {
    const path = openedPath(value);
    if (path) out.push({ key, path, folder: kind !== 'file', value: value as string });
  });
  return out;
}

/**
 * The values of the walked keys ({@link walkManifest}) and of the document's
 * declared `imports` that are repository paths not written as every reader
 * opens them ({@link isCanonicalPath}): (key, value) pairs, the value as
 * written. A URL or other `scheme:` value, and a blank one, is no repository
 * path. With `path_access` on, a change may not add such a pair
 * (config-source/apply-change.ts `contentDeclarationRefusal`).
 */
export function misspelledReferences(raw: Record<string, unknown>): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  const visit = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || SCHEME.test(value.trim())) return;
    if (!isCanonicalPath(value, key === 'imports')) out.push({ key, value });
  };
  walkManifest(raw, [], null, visit);
  for (const value of list(raw.imports)) visit('imports', value);
  return out;
}

/** The folder a session's box mounts the Drive at (drives/folders.ts `DRIVES_ROOT`): every path under it is Drive content. */
export const BOX_DRIVES_ROOT = '/drives';

/** The folder a session's box holds the workspace at: `/workspace/<path>` is the repository path `<path>`. */
const BOX_WORKSPACE_ROOT = '/workspace';

/**
 * True for workspace content as a command or a config file may name it: a
 * repository path that is content ({@link isContentPath}) or a folder whose
 * files are (`memory`, `apps/site`), or a path under the box's Drive mount
 * (`/drives/...`, {@link BOX_DRIVES_ROOT}).
 */
export function namesContent(path: string, folder: boolean): boolean {
  if (path === BOX_DRIVES_ROOT || path.startsWith(`${BOX_DRIVES_ROOT}/`)) return true;
  return isContentPath(path) || (folder && isContentPath(`${path}/child/file`));
}

/**
 * The manifest keys whose value is a shell command the config runs in the
 * box (Drive-style Access Plan A4.9, AD49): a program agent's `run`, the
 * `config_validator`, the `entrypoint` of an environment and of a template,
 * and the `setup` steps of an environment and of a deprecated agent
 * `workspace` (a command, or `{ run, cwd }`, whose `cwd` is a folder). The
 * schema-driven test (config-paths.test.ts) fails when a command field of
 * the manifest schema is missing here.
 */
function walkCommands(raw: Record<string, unknown>, visit: (key: string, command: unknown, cwd: boolean) => void): void {
  const entries = (value: unknown) => Object.entries(table(value) ?? {});
  const named = (value: unknown) => list(value).map((entry, index) => [typeof table(entry)?.slug === 'string' ? (table(entry)!.slug as string) : String(index), table(entry)] as const);
  const setup = (key: string, steps: unknown) =>
    list(steps).forEach((step, index) => {
      if (typeof step === 'string') return visit(`${key}.${index}`, step, false);
      visit(`${key}.${index}.run`, table(step)?.run, false);
      visit(`${key}.${index}.cwd`, table(step)?.cwd, true);
    });
  for (const [name, entry] of entries(raw.agents)) {
    visit(`agents.${name}.run`, table(entry)?.run, false);
    setup(`agents.${name}.workspace.setup`, table(table(entry)?.workspace)?.setup);
  }
  visit('config_validator', raw.config_validator, false);
  for (const [name, entry] of entries(raw.environments)) {
    visit(`environments.${name}.entrypoint`, table(entry)?.entrypoint, false);
    setup(`environments.${name}.setup`, table(entry)?.setup);
  }
  for (const [slug, entry] of named(raw.sandboxes)) visit(`sandboxes.${slug}.entrypoint`, entry?.entrypoint, false);
  for (const [slug, entry] of named(table(raw.sandbox)?.templates)) visit(`sandbox.templates.${slug}.entrypoint`, entry?.entrypoint, false);
}

/** A part of a command word the check cannot resolve: `$name`, `${…}`, `$(…)`, a backtick substitution, a leading `~`. */
const UNRESOLVED = '\u0000';
/** An unquoted glob of a command word: `*`, `?`, `[…]`, a `{a,b}` brace list. */
const GLOB = '\u0001';
/** A path segment of a command word that is only unresolved parts and globs. */
const OPEN_SEGMENT = /^[\u0000\u0001]+$/;
/** The folder names content starts at: `memory/`, `apps/<name>/` in the workspace, `/drives` in the box. */
const CONTENT_ROOTS = ['memory', 'apps', 'drives'];

/** One word of a shell command: `raw` as written; `text` without quotes and escapes, each unresolved part {@link UNRESOLVED}, each glob {@link GLOB}. */
interface ShellWord {
  raw: string;
  text: string;
}

/**
 * The words of the shell command `command`, as a POSIX shell splits them
 * before it expands them: on unquoted space, `;`, `|`, `&`, `<`, `>`, `(`
 * and `)`. A quote or a backslash joins; a `$(…)`, `` `…` `` or `${…}`
 * stays in its word as one unresolved part, and its body, a command
 * itself, goes to `nested`.
 */
function shellWords(command: string, nested: (body: string) => void): ShellWord[] {
  const words: ShellWord[] = [];
  const n = command.length;
  let i = 0;
  let start = -1;
  let text = '';
  /** The index after the `close` that ends what starts at `from`, with nesting by `open` and quotes skipped; `n` when none. */
  const closing = (from: number, open: string, close: string): number => {
    let depth = 1;
    for (let j = from; j < n; j++) {
      const c = command[j];
      if (c === '\\') j++;
      else if (c === "'") j = command.indexOf("'", j + 1) < 0 ? n : command.indexOf("'", j + 1);
      else if (c === open && open !== close) depth++;
      else if (c === close && --depth === 0) return j + 1;
    }
    return n;
  };
  /** At `$` (index `i`): the index after the expansion, adding it to `text`; `i` when the `$` is literal. */
  const expansion = (quoted: boolean): number => {
    const next = command[i + 1] ?? '';
    if (next === '(') {
      const end = closing(i + 2, '(', ')');
      nested(command.slice(i + 2, end - 1));
      text += UNRESOLVED;
      return end;
    }
    if (next === '{') {
      const end = closing(i + 2, '{', '}');
      // `${name:-word}` and the like: the word after the operator is read as a command too.
      nested(command.slice(i + 2, end - 1).replace(/^[#!]?(?:[A-Za-z_]\w*|[0-9@*#?$!-])/, '').replace(/^(?::?[-=+?]|#{1,2}|%{1,2}|\/{1,2}|\^{1,2}|,{1,2})/, ''));
      text += UNRESOLVED;
      return end;
    }
    if (!quoted && next === "'") {
      const close = command.indexOf("'", i + 2);
      const end = close < 0 ? n : close;
      text += command.slice(i + 2, end);
      return end + 1;
    }
    const name = /^(?:[A-Za-z_]\w*|[0-9@*#?$!-])/.exec(command.slice(i + 1));
    if (!name) return i;
    text += UNRESOLVED;
    return i + 1 + name[0].length;
  };
  const backtick = (): number => {
    const end = closing(i + 1, '`', '`');
    nested(command.slice(i + 1, end - 1));
    text += UNRESOLVED;
    return end;
  };
  const finish = () => {
    if (start >= 0) words.push({ raw: command.slice(start, i), text });
    start = -1;
    text = '';
  };
  while (i < n) {
    const c = command[i]!;
    if (/\s/.test(c) || ';|&<>()'.includes(c)) {
      finish();
      i++;
      continue;
    }
    if (start < 0) start = i;
    if (c === '\\') {
      text += command[i + 1] ?? '';
      i += 2;
    } else if (c === "'") {
      const close = command.indexOf("'", i + 1);
      const end = close < 0 ? n : close;
      text += command.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"' || (c === '$' && command[i + 1] === '"')) {
      i += c === '"' ? 1 : 2;
      while (i < n && command[i] !== '"') {
        const q = command[i]!;
        if (q === '\\' && '$`"\\'.includes(command[i + 1] ?? '')) {
          text += command[i + 1];
          i += 2;
        } else if (q === '$') {
          const after = expansion(true);
          if (after === i) text += '$';
          i = after === i ? i + 1 : after;
        } else if (q === '`') i = backtick();
        else {
          text += q;
          i++;
        }
      }
      i++;
    } else if (c === '$') {
      const after = expansion(false);
      if (after === i) text += '$';
      i = after === i ? i + 1 : after;
    } else if (c === '`') i = backtick();
    else if (c === '~' && i === start) {
      // `~` and `~user` up to the first `/`.
      text += UNRESOLVED;
      i++;
      while (i < n && /[\w.-]/.test(command[i]!)) i++;
    } else if (c === '*' || c === '?') {
      text += GLOB;
      i++;
    } else if (c === '[' || c === '{') {
      // A closed bracket class, or a brace list with `,` or `..`, in the same word; else a literal character.
      const rest = /^[^\s;|&<>()'"]*/.exec(command.slice(i + 1))![0];
      const close = rest.indexOf(c === '[' ? ']' : '}');
      const body = close < 0 ? '' : rest.slice(0, close);
      if (close > 0 && (c === '[' || body.includes(',') || body.includes('..'))) {
        text += GLOB;
        i += close + 2;
      } else {
        text += c;
        i++;
      }
    } else {
      text += c;
      i++;
    }
  }
  finish();
  return words;
}

/** True when the path segment `segment` (unresolved parts and globs as any text) can be a folder content starts at. */
function mayNameContentRoot(segment: string): boolean {
  const pattern = new RegExp(`^${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\u0000\u0001]+/g, '.*')}$`);
  return CONTENT_ROOTS.some((root) => pattern.test(root));
}

/**
 * True when the path `piece`, with a part the check cannot resolve or a
 * glob, may reach workspace content. Segments are read in order:
 *
 * - a glob segment at a level content starts at (the repository root, the
 *   box's `/`, `/workspace/`) that can match `memory`, `apps` or `drives`
 *   (`*`, `m*`, `/d*`);
 * - after an unresolved part or a glob, the level is unknown: any later
 *   segment that can be `memory`, `apps` or `drives` (`$PWD/memory/x`,
 *   `~/apps/site`, `` `pwd`/memory ``, `$X/drives/team`, `mem$X`).
 *
 * A segment that is only an unresolved part (`$HOME`, `${CACHE_DIR}`), and a
 * segment that is only a glob below an unknown level (`$HOME/.cache/*`), is
 * taken as no content: the check cannot know where a variable points, and
 * refusing every one would refuse most setup steps. This is the residual.
 */
function mayReachContent(piece: string): boolean {
  const segments = piece.split('/');
  const absolute = segments[0] === '';
  let level = absolute ? 1 : 0;
  while (!absolute && (segments[level] === '.' || segments[level] === '..')) level++;
  let known = true;
  for (let index = absolute ? 1 : level; index < segments.length; index++) {
    const segment = segments[index]!;
    const open = segment.includes(UNRESOLVED) || segment.includes(GLOB);
    const root = known && (index === level || (absolute && index === 2 && segments[1] === 'workspace'));
    if (!open) {
      if (!known && CONTENT_ROOTS.includes(segment)) return true;
      continue;
    }
    if (OPEN_SEGMENT.test(segment)) {
      if (root && !segment.includes(UNRESOLVED)) return true;
    } else if ((root || !known) && mayNameContentRoot(segment)) return true;
    known = false;
  }
  return false;
}

/** The refusal code of a command word the AD49 check cannot resolve and that may reach workspace content ({@link commandReferences}). */
export const COMMAND_UNRESOLVED_CODE = 'config_command_unresolved';

/**
 * The paths a shell command the manifest runs names ({@link walkCommands}).
 * The command is split into words as a shell splits it ({@link shellWords}:
 * quotes and backslashes join, `$(…)`, `` `…` `` and `${…}` bodies are read
 * as commands too), and each word into the parts a program reads as paths:
 * at `=`, `,` and `:` (`--out=memory/x`, `PYTHONPATH=memory/lib:scripts`),
 * with curl's leading `@` dropped (`-d @/drives/team/x`). A part that starts
 * with `-` is an option. Each other part is a path:
 *
 * - written as a repository path (`memory/run.sh`, `./apps/site/x.py`,
 *   `memory`, a `cd -P` target): kept, `/` or not;
 * - under the box's workspace (`/workspace/memory/x`, read as `memory/x`)
 *   or under its Drive mount (`/drives/agent/x.sh`, kept as written);
 * - another absolute path (`/etc/hosts`), a URL's `//host/…`: nothing here.
 *
 * A `..` that climbs above the command's folder is dropped: that folder may
 * be a clone under `/workspace` (`../memory/x` names `memory/x`). A setup
 * step's `cwd` is one path, taken whole.
 *
 * Fail closed (Strix, A4.9 round 3): a part the check cannot resolve (a
 * `$` expansion, a substitution, a leading `~`) or a glob names the literal
 * folders before it as a path (`memory/*.md` names `memory`), and when the
 * rest may reach content ({@link mayReachContent}: `$PWD/memory/x`,
 * `~/memory/x`, `` `pwd`/apps/x ``, `*\/secret.json`, `/d*\/team`) the whole
 * word, as written, is an `unresolved` reference. A word is no proof the
 * command reads the path, so only {@link contentDeclarations} reads these:
 * a part that names workspace content makes the command a declaration of
 * it, and an `unresolved` word is refused as one the check cannot read
 * (config-source/apply-change.ts, `config_command_unresolved`).
 */
export function commandReferences(raw: Record<string, unknown>): ConfigReference[] {
  const out: ConfigReference[] = [];
  const add = (key: string, word: string, value = word) => {
    const drive = word === BOX_DRIVES_ROOT || word.startsWith(`${BOX_DRIVES_ROOT}/`);
    const inBox = word === BOX_WORKSPACE_ROOT || word.startsWith(`${BOX_WORKSPACE_ROOT}/`) ? word.slice(BOX_WORKSPACE_ROOT.length + 1) : word;
    // A command's folder is `/workspace` or a clone under it: a `..` that climbs out of it may land in the workspace, so
    // the climb is dropped (`../memory/x` names `memory/x`).
    const path = drive ? `/${canonicalTreePath(word)}` : inBox.startsWith('/') ? null : openedPath(posix.normalize(inBox).replace(/^(?:\.\.\/)+/, ''));
    if (path && path !== '.') out.push({ key, path, folder: true, value });
  };
  const visit = (key: string, command: string) => {
    for (const word of shellWords(command, (body) => visit(key, body))) {
      let unresolved = false;
      for (const part of word.text.split(/[=,:]/)) {
        const unquoted = part.startsWith('@') ? part.slice(1) : part;
        if (!unquoted || unquoted.startsWith('-')) continue;
        // A `~` after `=` or `:` expands as one at the start of a word (`PATH=~/bin:$PATH`).
        const piece = unquoted.startsWith('~') ? UNRESOLVED + unquoted.slice(unquoted.includes('/') ? unquoted.indexOf('/') : unquoted.length) : unquoted;
        const segments = piece.split('/');
        const open = segments.findIndex((segment) => segment.includes(UNRESOLVED) || segment.includes(GLOB));
        if (open < 0) {
          add(key, piece, word.raw);
          continue;
        }
        // The folders before the first open part name a path as written (`memory/*.md` names `memory`).
        const literal = segments.slice(0, open).join('/');
        if (literal) add(key, literal, word.raw);
        unresolved ||= mayReachContent(piece);
      }
      if (unresolved) out.push({ key, path: word.raw, folder: true, value: word.raw, unresolved: true });
    }
  };
  walkCommands(raw, (key, command, cwd) => {
    if (typeof command !== 'string') return;
    if (cwd) return add(key, command.trim());
    visit(key, command);
  });
  return out;
}

/**
 * The declarations of workspace content (`memory/`, `apps/<slug>/`,
 * {@link isContentPath}; under a command, also the box's `/drives/`) a
 * merged manifest document (`raw`, its imported files `importFiles`, a
 * legacy manifest's `legacyOpencodeDir`) makes: each
 * {@link manifestReferences} pair whose path is content, or names a folder
 * whose files are (`memory/skills/x`, `apps/site`, `apps`), each
 * {@link commandReferences} word that names content (A4.9), and each command
 * word the check cannot resolve that may reach content (`unresolved`, its
 * path the word as written). Sorted by key,
 * then path. The rule of Drive-style Access Plan AD49: a key that newly
 * reads content is refused, also when another key reads the same path
 * already (config-source/apply-change.ts `contentDeclarationRefusal`).
 */
export function contentDeclarations(raw: Record<string, unknown>, importFiles: readonly string[] = [], legacyOpencodeDir: string | null = null): ConfigReference[] {
  return [...manifestReferences(raw, importFiles, legacyOpencodeDir), ...commandReferences(raw)]
    .filter(({ path, folder, unresolved }) => unresolved === true || namesContent(path, folder))
    .sort((a, b) => (a.key === b.key ? a.path.localeCompare(b.path) : a.key < b.key ? -1 : 1));
}

/**
 * The files and folders of {@link walkManifest}: what a merged manifest
 * document names (`raw`, imports resolved), plus the imported files
 * themselves (`importFiles`). Every key the walk reads is classified (A4.9):
 * the extension pi sources, the eval suites' `config` files and `tasks` /
 * `datasets` folders and the template `dockerfile`s too, as the git import
 * (`referencesAt`, config-source/git-import.ts) and the release builder read
 * them. A pi source may be a module file or a package folder: both.
 * Each value as {@link referencePath} reads it, the rule config paths had
 * before the AD49 walk (`memory//x` names nothing here).
 */
export function configReferences(raw: Record<string, unknown>, importFiles: readonly string[] = []): { files: Set<string>; folders: Set<string> } {
  const files = new Set<string>();
  const folders = new Set<string>();
  walkManifest(raw, importFiles, null, (_key, value, kind) => {
    const path = referencePath(value);
    if (!path) return;
    if (kind !== 'folder') files.add(path);
    if (kind !== 'file') folders.add(path);
  });
  return { files, folders };
}
