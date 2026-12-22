/**
 * `<details><summary>Title</summary> … </details>`: a collapsible section.
 * Its body is markdown with blank lines, so `splitMarkdown` cuts it into many
 * blocks; `foldDetails` puts one section back into one block. An unclosed
 * section (still streaming) runs to the end of the text.
 */

const OPEN_LINE = /(^|\n)[ \t]*<details(?:\s[^>]*)?>/i;
const TAG = /<(\/?)details(?:\s[^>]*)?>/gi;
const COMMENT_BLOCK = /^\s*<!--[\s\S]*?-->\s*$/;
const DETAILS = /^\s*<details(\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)(?:<\/summary>|$))?/i;

/** Index after the `</details>` that closes the first `<details>`, or -1. */
function closingEnd(text: string): number {
  let depth = 0;
  for (const tag of text.matchAll(TAG)) {
    depth += tag[1] ? -1 : 1;
    if (depth === 0) return tag.index + tag[0].length;
  }
  return -1;
}

export function foldDetails(blocks: string[]): string[] {
  // Most messages hold no HTML: hand the same array back.
  if (!blocks.some((block) => block.includes('<'))) return blocks;
  const out: string[] = [];
  const rest = [...blocks];
  for (let block = rest.shift(); block !== undefined; block = rest.shift()) {
    if (COMMENT_BLOCK.test(block)) continue;
    const open = OPEN_LINE.exec(block);
    if (!open || block.slice(0, open.index).includes('```')) {
      out.push(block);
      continue;
    }
    if (block.slice(0, open.index).trim()) out.push(block.slice(0, open.index));
    let section = block.slice(open.index).trimStart();
    let end = closingEnd(section);
    while (end < 0 && rest.length > 0) {
      section += `\n\n${rest.shift()}`;
      end = closingEnd(section);
    }
    out.push(end < 0 ? section : section.slice(0, end));
    if (end >= 0 && section.slice(end).trim()) rest.unshift(section.slice(end).trimStart());
  }
  return out;
}

export interface DetailsBlock {
  summary: string;
  body: string;
  /** `<details open>`. */
  open: boolean;
  /** The closing tag has arrived. */
  closed: boolean;
}

export function parseDetails(block: string): DetailsBlock | null {
  const head = DETAILS.exec(block);
  if (!head) return null;
  const inner = block.slice(head[0].length);
  const closed = closingEnd(block) >= 0;
  return {
    summary: (head[2] ?? '').trim() || 'Details',
    body: (closed ? inner.replace(/<\/details>\s*$/i, '') : inner.replace(/<\/?[a-z]*$/i, '')).trim(),
    open: /\bopen\b/i.test(head[1] ?? ''),
    closed,
  };
}
