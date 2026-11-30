/**
 * YAML text read from a repository, parsed in time that grows with its
 * length. The `yaml` library checks each map key against every earlier key of
 * the same map, so its time grows with the square of a map's keys: one
 * 380 KB map of 40,000 keys took 5.7 s (Bun 1.4.3, Apple M-series). The API
 * parses repository YAML on its shared event loop, so every such parse goes
 * through here: the library parses without its key check, one pass over the
 * document then reports each duplicate key with the library's own error, and
 * text past `YAML_TEXT_MAX_CHARS` is not parsed at all.
 *
 * An alias (`*name`) repeats the node its anchor names, so a short file can
 * read as a much larger value: `yamlValueChars` measures that value, and
 * kortix.yaml's readers refuse one past `YAML_TEXT_MAX_CHARS`.
 */

import { isMap, isScalar, LineCounter, parseDocument, visit, YAMLParseError, type Document, type Pair } from 'yaml';

/**
 * The characters one YAML text from a repository may hold: kortix.yaml, and
 * the root with all its imports together. Prod's largest kortix.yaml held
 * 244,636 characters with its imports merged (2026-11-30). Parsing 1 Mi
 * characters takes 60-270 ms on an Apple M-series core, by shape.
 */
export const YAML_TEXT_MAX_CHARS = 1024 * 1024;

/** The message of a text over `maxChars`. */
export function yamlTextTooLargeMessage(maxChars: number): string {
  return `the file holds more than ${maxChars.toLocaleString('en-US')} characters, the most Kortix reads`;
}

/**
 * `parseDocument` for repository text. The same document and errors as the
 * library's default, duplicate keys included, at a cost linear in the text.
 * Text longer than `maxChars` is not parsed: an empty document with one error.
 */
export function parseYamlDocument(
  text: string,
  options: { lineCounter?: LineCounter; maxChars?: number } = {},
): Document.Parsed {
  const maxChars = options.maxChars ?? YAML_TEXT_MAX_CHARS;
  if (text.length > maxChars) {
    const doc = parseDocument('', { uniqueKeys: false });
    const error = new YAMLParseError([0, 1], 'IMPOSSIBLE', yamlTextTooLargeMessage(maxChars));
    error.linePos = [{ line: 1, col: 1 }];
    doc.errors.push(error);
    return doc;
  }
  const lineCounter = options.lineCounter ?? new LineCounter();
  const doc = parseDocument(text, { uniqueKeys: false, lineCounter });
  const duplicates = duplicateKeyErrors(doc, lineCounter);
  if (duplicates.length > 0) {
    doc.errors.push(...duplicates);
    // The library reports errors in text order; a duplicate takes its place among them.
    doc.errors.sort((a, b) => a.pos[0] - b.pos[0]);
  }
  return doc;
}

/** `yaml.parse` for repository text: the value, or the first error thrown. */
export function parseYamlText(text: string, options: { maxChars?: number } = {}): unknown {
  const doc = parseYamlDocument(text, options);
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc.toJS();
}

/**
 * The library's `DUPLICATE_KEY` error for each key a map already holds: two
 * scalar keys of one value, compared with `===` as the library does. One Set
 * per map, so the pass is linear in the document.
 */
function duplicateKeyErrors(doc: Document.Parsed, lineCounter: LineCounter): YAMLParseError[] {
  const errors: YAMLParseError[] = [];
  visit(doc, {
    Map(_, map) {
      if (!isMap(map)) return;
      const seen = new Set<unknown>();
      for (const pair of map.items as Pair[]) {
        if (!isScalar(pair.key)) continue;
        const value = pair.key.value;
        // `NaN === NaN` is false: the library never calls two `.nan` keys the same.
        if (typeof value === 'number' && Number.isNaN(value)) continue;
        if (!seen.has(value)) {
          seen.add(value);
          continue;
        }
        const offset = pair.key.range?.[0] ?? 0;
        const at = lineCounter.linePos(offset);
        const error = new YAMLParseError([offset, offset + 1], 'DUPLICATE_KEY', `Map keys must be unique at line ${at.line}, column ${at.col}`);
        error.linePos = [at, lineCounter.linePos(offset + 1)];
        errors.push(error);
      }
    },
  });
  return errors;
}

/**
 * The characters of `value` once every alias is written out: its strings and
 * keys, counted again at each place an alias repeats them, and 1 for each
 * other value. Stops once past `limit`: the walk costs at most that many steps.
 */
export function yamlValueChars(value: unknown, limit: number): number {
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0 && total <= limit) {
    const item = stack.pop();
    if (typeof item === 'string') total += item.length;
    else if (Array.isArray(item)) {
      total += 1;
      for (const entry of item) stack.push(entry);
    } else if (item !== null && typeof item === 'object' && !(item instanceof Date)) {
      total += 1;
      for (const key of Object.keys(item)) {
        total += key.length;
        stack.push((item as Record<string, unknown>)[key]);
      }
    } else total += 1;
  }
  return total;
}

/** The message of a value past `maxChars` once its aliases are written out. */
export function yamlValueTooLargeMessage(maxChars: number): string {
  return `the file reads as more than ${maxChars.toLocaleString('en-US')} characters once its aliases (*name) are written out, the most Kortix reads`;
}

/** What `yamlTextValue` returns for a value past `YAML_TEXT_MAX_CHARS`. */
export const TOO_LARGE: unique symbol = Symbol('yaml value too large');

/**
 * `doc.toJS()`, or `TOO_LARGE` when the value holds more than
 * `YAML_TEXT_MAX_CHARS` once its aliases are written out. The library's own
 * alias bound (`maxAliasCount`) throws a `ReferenceError`: that is
 * `TOO_LARGE` too, not a crash of the reader.
 */
export function yamlTextValue(doc: Document): unknown {
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (error) {
    if (error instanceof ReferenceError) return TOO_LARGE;
    throw error;
  }
  return yamlValueChars(value, YAML_TEXT_MAX_CHARS) > YAML_TEXT_MAX_CHARS ? TOO_LARGE : value;
}
