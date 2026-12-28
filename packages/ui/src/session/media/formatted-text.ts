import rehypeSanitize from 'rehype-sanitize';
import rehypeStringify from 'rehype-stringify';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';

import { markdownToPlainText } from '../../workspace/spaces/space-timeline';

type Node = { type: string; value?: string; children?: Node[] };

/** A message is typed text: a new line stays a new line, and a typed `<tag>` stays words. */
function asTyped() {
  const visit = (node: Node) => {
    node.children = node.children?.flatMap((child) => {
      visit(child);
      if (child.type !== 'text' && child.type !== 'html') return [child];
      return child.value!.split('\n').flatMap((value, line) => [...(line ? [{ type: 'break' }] : []), ...(value ? [{ type: 'text', value }] : [])]);
    });
  };
  return visit as (tree: unknown) => void;
}

const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(asTyped)
  .use(remarkRehype)
  .use(rehypeSanitize)
  .use(rehypeStringify);

export const formattedHtml = (markdown: string): string => String(processor.processSync(markdown));

/**
 * Copies a message the way it reads: a document or an email gets real bold,
 * lists and links, a plain text field gets the words without the marks.
 */
export async function copyFormatted(markdown: string): Promise<boolean> {
  const plain = markdownToPlainText(markdown);
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard.write) await navigator.clipboard.writeText(plain);
    else {
      const part = (text: string, type: string) => new Blob([text], { type });
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/html': part(formattedHtml(markdown), 'text/html'), 'text/plain': part(plain, 'text/plain') }),
      ]);
    }
    return true;
  } catch {
    return false;
  }
}
