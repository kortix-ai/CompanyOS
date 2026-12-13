/**
 * How a tool's relative imports resolve to the files a release ships: the
 * rules of the release builder's import closure (release-tree.ts
 * `importClosure`), shared with the AD49 nested check of a config change
 * (projects/config-source/nested-references.ts), so the two follow the same
 * files and can never differ (Drive-style Access Plan A4.9, Strix round 3).
 * Pure: no read, no state.
 */
import { posix } from 'node:path';

/** What Bun tries, in order, for a relative import: the path, then each extension, then a directory index. */
export const IMPORT_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'] as const;

/** A code file: what the `folders` scope parses in a tool's folder, and what a pi package folder runs. */
export const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** An import specifier longer than this resolves to nothing: no tool imports a path this long. */
export const MAX_SPECIFIER_CHARS = 1_024;

/**
 * A module larger than this is never parsed for imports: Bun's import scan
 * takes ~9.5 ms per MiB of plain code (measured 2026-11-24) and up to ~70 ms
 * per MiB of code built to be slow (Strix), so one parse takes at most
 * ~35 ms. The release builder ships such a module unparsed; the AD49 check
 * refuses it, as it cannot see what it imports.
 */
export const MAX_PARSED_MODULE_BYTES = 512 * 1024;

/** True for an import specifier the closure follows: relative (`./`, `../`), at most {@link MAX_SPECIFIER_CHARS} long. */
export function followsImport(specifier: string): boolean {
  return (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.length <= MAX_SPECIFIER_CHARS;
}

/**
 * The files the import `specifier` of module `from` may load, in the order Bun
 * tries them: the first one the tree holds is the one followed, whatever its
 * name (an extensionless module too). Call only for a specifier
 * {@link followsImport} follows.
 */
export function importCandidates(from: string, specifier: string): string[] {
  return resolutionCandidates(posix.normalize(posix.join(posix.dirname(from), specifier)));
}

/** The files an import that resolves to the normalized path `base` may load, in the order Bun tries them ({@link importCandidates}). */
export function resolutionCandidates(base: string): string[] {
  // `./x.js` names `x.ts` in TypeScript, and Bun resolves it so.
  return [...IMPORT_SUFFIXES.map((suffix) => base + suffix), base.replace(/js$/, 'ts'), ...IMPORT_SUFFIXES.slice(1).map((suffix) => `${base}/index${suffix}`)];
}

/** True for a file the closure parses for imports once it follows it: any file but a symlink (`120000`) and a JSON file. */
export function parsesImports(path: string, mode: string | null = null): boolean {
  return mode !== '120000' && !path.endsWith('.json');
}

/** The loader Bun parses a module at `path` with. */
export function importLoaderOf(path: string): 'tsx' | 'jsx' | 'ts' | 'js' {
  return path.endsWith('.tsx') ? 'tsx' : path.endsWith('.jsx') ? 'jsx' : /\.[cm]?ts$/.test(path) ? 'ts' : 'js';
}
