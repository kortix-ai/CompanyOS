/**
 * What a person typed, as they meant it to look. Pure, no React.
 */

/** Lines from which a message folds. */
export const FOLD_LINES = 12;
/** Characters from which a message folds. */
export const FOLD_CHARS = 900;

/** A message long enough to fold behind "Show more". Pure. */
export const isLongMessage = (text: string) => text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;

/** Marks a person types on purpose: a list, bold, code, a quote. One `#` or `*` alone is only a character. */
const MARKUP = /(^|\n)\s*(?:[-*]\s+\S|\d+[.)]\s+\S|>\s+\S)|\*\*[^\s*][^\n]*?\*\*|`[^`\n]+`|(^|\n)```/;

/**
 * The text as markdown when the person wrote some, else null (plain text
 * draws as typed). Their line breaks stay, and what only looks like markup
 * outside of code (HTML, a `#` heading) stays the characters they typed. Pure.
 */
export function personMarkdown(text: string): string | null {
  if (!MARKUP.test(text)) return null;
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
