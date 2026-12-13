/**
 * The paths config files name inside themselves (Drive-style Access Plan
 * A4.9, AD49): what the readers of a merged manifest load once they open the
 * files the manifest names. AD49 says a config field may not name workspace
 * content; these are the fields one file deeper:
 *
 * - an eval suite's `config` file: its `tasks` and `datasets` paths, which the
 *   job planner reads (projects/evals/config.ts `resolveSuite`);
 * - a Postman connector's repository `spec`: every file the Postman reader
 *   loads for it, an index's entity and definition files
 *   (connectors/postman-source.ts `resolvePostmanSource`);
 * - a tool module and a repository pi package (a module, or the modules of
 *   its folder): each import a module of it names, followed through the
 *   modules the version holds (the release builder's closure,
 *   config-releases/release-tree.ts `importClosure`). A relative import
 *   resolves against the module's folder; `/workspace/<path>` is `<path>`;
 *   `/drives/...` is the Drive.
 *
 * Each is a {@link ConfigReference} keyed by the manifest key that leads to
 * it (`evals.<name>.config.tasks`, `connectors.<slug>.spec.files`,
 * `tools.<name>.imports`, `extensions.<name>.pi.imports`), with the value as
 * the file writes it. Only the ones that name workspace content
 * ({@link namesContent}) are kept: config-source/apply-change.ts compares
 * them before and after a change, as it does the manifest's own pairs.
 */
import { posix } from 'node:path';
import { parseYamlText, readEvalSuites } from '@kortix/manifest-schema';
import { resolvePostmanSource } from '../../connectors/postman-source';
import { BOX_DRIVES_ROOT, manifestReferences, namesContent, openedPath, repositorySpecs, type ConfigReference } from './config-paths';

/** What the nested walk reads of one version. */
export interface NestedFiles {
  /** The text of the file at `path`; null when the version holds none there or it cannot be read. */
  read(path: string): Promise<string | null>;
  /** The files directly in `folder` (`''` = the root), or under it when `recursive`. */
  list(folder: string, recursive: boolean): Promise<string[]>;
}

/** The sections a nested reference starts from: a change that touches none of them leaves every nested pair as it was. */
export const NESTED_SECTIONS = ['tools', 'extensions', 'evals', 'connectors'] as const;

/**
 * The most modules one walk parses (A4.9 round 2): a version whose tools and
 * pi packages need more fails the check closed ({@link NestedCheckTooLargeError}),
 * as a module past the bound could import workspace content.
 */
export const MAX_NESTED_MODULES = 500;

/** The refusal code of a check that needs more than {@link MAX_NESTED_MODULES} modules. */
export const NESTED_CHECK_TOO_LARGE_CODE = 'config_path_check_too_large';

/**
 * Thrown by {@link nestedContentDeclarations} when the version needs more
 * than `bound` modules followed: `module` is the first one it did not check,
 * `found` what the walk found before it (sorted, content only).
 */
export class NestedCheckTooLargeError extends Error {
  constructor(
    readonly bound: number,
    readonly module: string,
    readonly found: ConfigReference[],
  ) {
    super(
      `The config check follows at most ${bound} modules of the tools and pi packages the config names, and this config needs more: ${module} is the first it did not check. A module past the bound could import workspace content, so the check fails closed.`,
    );
    this.name = 'NestedCheckTooLargeError';
  }
}

/** The file suffixes Bun resolves an import with, in its order (config-releases/release-tree.ts `IMPORT_SUFFIXES`). */
const IMPORT_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/** A module file: what the walk parses for imports. */
export const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The folder a session's box holds the workspace at. */
const BOX_WORKSPACE = '/workspace/';

/**
 * Every content path the files a merged manifest document (`raw`) names
 * point at, one file deeper ({@link NestedFiles} reads `files`). Sorted by
 * key, then path. Throws {@link NestedCheckTooLargeError} when the modules
 * to follow are more than {@link MAX_NESTED_MODULES}.
 */
export async function nestedContentDeclarations(raw: Record<string, unknown>, files: NestedFiles): Promise<ConfigReference[]> {
  const modules = await moduleImportReferences(raw, files);
  const found = [...(await evalJobReferences(raw, files)), ...(await postmanSpecReferences(raw, files)), ...modules.refs]
    .filter(({ path, folder }) => namesContent(path, folder))
    .sort((a, b) => (a.key === b.key ? a.path.localeCompare(b.path) : a.key < b.key ? -1 : 1));
  if (modules.unchecked !== null) throw new NestedCheckTooLargeError(MAX_NESTED_MODULES, modules.unchecked, found);
  return found;
}

/**
 * The files a change must touch, or the manifest keys it must change, for
 * {@link nestedContentDeclarations} to answer differently: every eval
 * suite's `config` file, every Postman spec and the files under its
 * `.postman` folder, and every module file. A version where a change writes
 * none of them and leaves {@link NESTED_SECTIONS} as they were keeps its
 * nested pairs: apply-change skips the walk then, and reads nothing more.
 */
export function nestedInputsTouched(raw: Record<string, unknown>, written: readonly string[]): boolean {
  const named = new Set(manifestReferences(raw).filter(({ key }) => key.startsWith('evals.') || key.startsWith('connectors.')).map(({ path }) => path));
  const postmanRoots = repositorySpecs(raw).filter(({ provider }) => provider === 'postman').map(({ spec }) => posix.dirname(spec));
  return written.some((path) => MODULE_FILE.test(path) || named.has(path) || postmanRoots.some((root) => root === '.' || path.startsWith(`${root}/`)));
}

/** The repository path an absolute or relative path a config file writes names; `/drives/...` as written; null outside the repository. */
function nestedPath(value: string, from: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed === BOX_DRIVES_ROOT || trimmed.startsWith(`${BOX_DRIVES_ROOT}/`)) return posix.normalize(trimmed);
  if (trimmed.startsWith(BOX_WORKSPACE)) return openedPath(posix.normalize(trimmed.slice(BOX_WORKSPACE.length)));
  if (trimmed.startsWith('/')) return null;
  const joined = posix.normalize(posix.join(from, trimmed));
  return joined === '..' || joined.startsWith('../') ? null : openedPath(joined);
}

/** Each eval suite's `config` file: the `tasks` and `datasets` paths it names, as the manifest's own eval keys read them. */
async function evalJobReferences(raw: Record<string, unknown>, files: NestedFiles): Promise<ConfigReference[]> {
  const out: ConfigReference[] = [];
  for (const suite of readEvalSuites(raw.evals)) {
    const configPath = suite.configPath ? openedPath(suite.configPath) : null;
    if (!configPath) continue;
    const text = await files.read(configPath);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = configPath.endsWith('.json') ? JSON.parse(text) : parseYamlText(text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const { tasks, datasets } = parsed as Record<string, unknown>;
    // The same reader as the manifest's own `evals.<name>.tasks` / `.datasets`: a `git_url` source is another repository.
    for (const ref of manifestReferences({ evals: { [suite.name]: { tasks, datasets } } })) {
      out.push({ ...ref, key: ref.key.replace(/\.(tasks|datasets)$/, '.config.$1') });
    }
  }
  return out;
}

/** Each Postman connector's repository spec: every file the Postman reader asks for, a content one left unread. */
async function postmanSpecReferences(raw: Record<string, unknown>, files: NestedFiles): Promise<ConfigReference[]> {
  const out: ConfigReference[] = [];
  const slugOf = new Map(manifestReferences({ connectors: raw.connectors }).map(({ key, path }) => [path, key.replace(/\.spec$/, '')]));
  for (const { provider, spec } of repositorySpecs(raw)) {
    if (provider !== 'postman') continue;
    const key = `${slugOf.get(spec) ?? 'connectors'}.spec.files`;
    const load = async (source: string): Promise<string> => {
      const path = nestedPath(source, '');
      if (!path || path === spec) {
        const text = path ? await files.read(path) : null;
        if (text === null) throw new Error(`${source} is not in the version`);
        return text;
      }
      out.push({ key, path, folder: false, value: source });
      if (namesContent(path, false)) throw new Error(`${source} is workspace content`);
      const text = await files.read(path);
      if (text === null) throw new Error(`${source} is not in the version`);
      return text;
    };
    try {
      await resolvePostmanSource(spec, load);
    } catch {
      // A spec the Postman reader cannot use fails there the same way; the files it asked for are kept.
    }
  }
  return out;
}

/**
 * The imports of the modules each tool and each repository pi package of the
 * manifest loads, followed through the version. Each module is parsed once
 * (a module two roots share counts once); `unchecked` names the first module
 * past {@link MAX_NESTED_MODULES}, null when the walk followed every one.
 */
async function moduleImportReferences(raw: Record<string, unknown>, files: NestedFiles): Promise<{ refs: ConfigReference[]; unchecked: string | null }> {
  const out: ConfigReference[] = [];
  const roots: Array<{ key: string; modules: string[] }> = [];
  for (const ref of manifestReferences({ tools: raw.tools, extensions: raw.extensions })) {
    const key = `${ref.key}.imports`;
    if (ref.key.startsWith('tools.') || MODULE_FILE.test(ref.path)) roots.push({ key, modules: [ref.path] });
    else roots.push({ key, modules: (await files.list(ref.path, true).catch(() => [])).filter((path) => MODULE_FILE.test(path)) });
  }
  const listings = new Map<string, Promise<Set<string>>>();
  const holds = async (path: string) => {
    const folder = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    let listing = listings.get(folder);
    if (!listing) listings.set(folder, (listing = files.list(folder, false).then((paths) => new Set(paths), () => new Set<string>())));
    return (await listing).has(path);
  };
  // Each module's import specifiers, null for a path the version does not hold.
  const parsed = new Map<string, string[] | null>();
  let count = 0;
  for (const { key, modules } of roots) {
    const seen = new Set<string>();
    const queue = [...modules];
    while (queue.length > 0) {
      const module = queue.shift()!;
      if (seen.has(module)) continue;
      seen.add(module);
      if (!parsed.has(module)) {
        const text = await files.read(module);
        if (text !== null && count >= MAX_NESTED_MODULES) return { refs: out, unchecked: module };
        if (text !== null) count++;
        parsed.set(module, text === null ? null : importsOf(module, text));
      }
      for (const specifier of parsed.get(module) ?? []) {
        const relative = specifier.startsWith('./') || specifier.startsWith('../');
        if (!relative && !specifier.startsWith('/')) continue;
        const path = nestedPath(specifier, posix.dirname(module));
        if (!path) continue;
        if (namesContent(path, true)) {
          out.push({ key, path, folder: true, value: specifier });
          continue;
        }
        if (path.startsWith('/')) continue;
        // The first module the version holds for it, as Bun resolves it (`./x.js` names `x.ts` too).
        const candidates = [...IMPORT_SUFFIXES.map((suffix) => path + suffix), path.replace(/js$/, 'ts'), ...IMPORT_SUFFIXES.slice(1).map((suffix) => `${path}/index${suffix}`)];
        for (const candidate of candidates) {
          if (await holds(candidate)) {
            if (MODULE_FILE.test(candidate)) queue.push(candidate);
            break;
          }
        }
      }
    }
  }
  return { refs: out, unchecked: null };
}

// replica-local: one import scanner per loader; scanImports keeps no state between calls.
const scanners = new Map<string, InstanceType<typeof Bun.Transpiler>>();

/** The import specifiers of module `path` (`text`); none when it does not parse. */
function importsOf(path: string, text: string): string[] {
  const loader = path.endsWith('.tsx') ? 'tsx' : path.endsWith('.jsx') ? 'jsx' : /\.[cm]?ts$/.test(path) ? 'ts' : 'js';
  let scanner = scanners.get(loader);
  if (!scanner) scanners.set(loader, (scanner = new Bun.Transpiler({ loader })));
  try {
    return scanner.scanImports(text).map((entry) => entry.path);
  } catch {
    return [];
  }
}
