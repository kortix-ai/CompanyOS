/**
 * What a person typed, as they meant it to look. Pure, no React.
 */

import { getFileCategory } from '../../files/viewer/preview-policy';
import { parseFileMentionReferences } from '../../session/thread/message-parsing';

/** Lines from which a message folds. */
export const FOLD_LINES = 12;
/** Characters from which a message folds. */
export const FOLD_CHARS = 900;

/** A message long enough to fold behind "Show more". Pure. */
export const isLongMessage = (text: string) => text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;

/** Marks a person types on purpose: a list, bold, code, a quote. One `#` or `*` alone is only a character. */
const MARKUP = /(^|\n)\s*(?:[-*]\s+\S|\d+[.)]\s+\S|>\s+\S)|\*\*[^\s*][^\n]*?\*\*|`[^`\n]+`|(^|\n)```/;

/** A file the person named with `@`: how the text writes it, and where the Agent reads it. */
export interface NamedFile {
  name: string;
  path: string;
}

/** The files a stored message names by their path, longest first. An artifact is named by its title and is not one. Pure. */
export const namedFiles = (stored: string): NamedFile[] =>
  parseFileMentionReferences(stored)
    .files.filter(({ name, path }) => name === path || name.startsWith('/'))
    .sort((a, b) => b.name.length - a.name.length);

/** A path typed or pasted after `@`, up to the first space; the punctuation of the sentence is not part of it. */
const TYPED_PATH = /(^|\s)@(\/(?:workspace|drives)\/\S*[^\s/.,;:!?)\]}'"])/g;

/** The text cut at every `@` file, the listed ones (`files`) and any other path: a plain run is a string. Pure. */
export function withNamedFiles(text: string, files: readonly NamedFile[]): (string | NamedFile)[] {
  let parts: (string | NamedFile)[] = [text];
  for (const file of files) {
    parts = parts.flatMap((part) =>
      typeof part === 'string' ? part.split(`@${file.name}`).flatMap((run, at) => (at > 0 ? [file, run] : [run])) : [part],
    );
  }
  return parts
    .flatMap((part) => {
      if (typeof part !== 'string') return [part];
      const cut: (string | NamedFile)[] = [];
      let from = 0;
      for (const match of part.matchAll(TYPED_PATH)) {
        const end = match.index + match[0].length;
        cut.push(part.slice(from, end - match[2]!.length - 1), { name: match[2]!, path: match[2]! });
        from = end;
      }
      return [...cut, part.slice(from)];
    })
    .filter((part) => part !== '');
}

/** The pictures and videos the text names with `@`, each once, in the order it names them: they also stand above it as a sent file does. Pure. */
export function namedMedia(text: string, files: readonly NamedFile[]): NamedFile[] {
  const seen = new Set<string>();
  return withNamedFiles(text, files).filter((part): part is NamedFile => {
    if (typeof part === 'string' || seen.has(part.path) || !['image', 'video'].includes(getFileCategory(part.path))) return false;
    seen.add(part.path);
    return true;
  });
}

/** `text` in one plain run, each `@` file by its name alone, as its chip in the message says it. `files`: the ones `namedFiles` read. Pure. */
export const withFileNames = (text: string, files: readonly NamedFile[] = []): string =>
  withNamedFiles(text, files)
    // A path the stored message does not list (an older one, a title cut short) ends at the first space.
    .map((part) => (typeof part === 'string' ? part.replace(/(^|\s)@(\/\S*[^\s/])/g, (_, before: string, path: string) => before + baseName(path)) : baseName(part.name)))
    .join('');

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * The text as markdown when the person wrote some, else null (plain text
 * draws as typed). Their line breaks stay, and what only looks like markup
 * outside of code (HTML, a `#` heading) stays the characters they typed.
 * `typed`: the words before anything was put into them. Pure.
 */
export function personMarkdown(text: string, typed = text): string | null {
  if (!MARKUP.test(typed)) return null;
  let code = false;
  const lines = text.split('\n');
  return lines
    .map((line, index) => {
      if (/^\s*```/.test(line)) {
        code = !code;
        return line;
      }
      if (code) return line;
      const safe = line
        .split(/(`[^`]*`)/)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(/</g, '&lt;')))
        .join('')
        .replace(/^(\s*)#/, '$1\\#');
      // Two spaces at the end keep a single line break; a blank line already is one.
      return safe.trim() && lines[index + 1]?.trim() ? `${safe}  ` : safe;
    })
    .join('\n');
}
