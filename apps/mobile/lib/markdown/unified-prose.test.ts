import { beforeAll, describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { compileProseBlock, mergeCompiledProseBlocks, type MarkdownItLike } from './unified-prose';

const appRequire = createRequire(import.meta.url);
const libraryRoot = realpathSync(join(appRequire.resolve('react-native-markdown-display/package.json'), '..'));
const MarkdownIt = createRequire(join(libraryRoot, 'package.json'))('markdown-it') as (o: {
  typographer: boolean;
}) => MarkdownItLike;

let md: MarkdownItLike;
beforeAll(() => {
  md = MarkdownIt({ typographer: true });
});

describe('unified-prose compiler', () => {
  test('merges paragraphs, headings, and bullet/ordered lists into one flat selectable run sequence', () => {
    const b1 = compileProseBlock('Intro paragraph with **bold** and *italic*.', md, {
      allowInteractiveSpans: true,
    });
    const b2 = compileProseBlock('## Section Heading', md, {
      allowInteractiveSpans: true,
    });
    const b3 = compileProseBlock('- **First:** alpha\n- **Second:** beta', md, {
      allowInteractiveSpans: true,
    });
    expect(b1).not.toBeNull();
    expect(b2).not.toBeNull();
    expect(b3).not.toBeNull();

    const merged = mergeCompiledProseBlocks([b1!, b2!, b3!]);
    const plain = merged.map((r) => r.text).join('');
    expect(plain).toContain('Intro paragraph with bold and italic.');
    expect(plain).toContain('\n\nSection Heading\n\n');
    expect(plain).toContain('•  First: alpha\n');
    expect(plain).toContain('•  Second: beta');
    expect(merged.some((r) => r.heading === 2 && r.text === 'Section Heading')).toBe(true);
    expect(merged.some((r) => r.bold && r.text === 'bold')).toBe(true);
    expect(merged.some((r) => r.italic && r.text === 'italic')).toBe(true);
    expect(merged.filter((r) => r.marker === 'bullet')).toHaveLength(2);
  });

  test('preserves links when interactive spans are allowed and defers them on Expo Go fallback', () => {
    const src = 'Visit [Kortix](https://kortix.ai) for details.';
    const allowed = compileProseBlock(src, md, { allowInteractiveSpans: true });
    expect(allowed).not.toBeNull();
    expect(allowed?.hasInteractiveSpan).toBe(true);
    expect(allowed?.runs.some((r) => r.linkHref === 'https://kortix.ai' && r.text === 'Kortix')).toBe(true);

    const deferred = compileProseBlock(src, md, { allowInteractiveSpans: false });
    expect(deferred).toBeNull();
  });

  test('excludes tables, fenced code, blockquotes, images, and hex swatches from prose merging', () => {
    expect(compileProseBlock('| A | B |\n|---|---|\n| 1 | 2 |', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('```ts\nconst x = 1;\n```', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('> Quoted text', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('![alt](https://example.com/a.png)', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('Accent `#0ea5e9` swatch.', md, { allowInteractiveSpans: true })).toBeNull();
  });

  test('supports default 1-indexed and custom-start nested ordered and unordered lists', () => {
    const defaultList = compileProseBlock('1. First step\n2. Second step', md, {
      allowInteractiveSpans: true,
    });
    expect(defaultList).not.toBeNull();
    const defaultText = defaultList!.runs.map((r) => r.text).join('');
    expect(defaultText).toContain('1.  First step');
    expect(defaultText).toContain('2.  Second step');
    expect(defaultText).not.toContain('0.');

    const list = compileProseBlock('2. Outer item\n   - Nested bullet\n3. Next outer', md, {
      allowInteractiveSpans: true,
    });
    expect(list).not.toBeNull();
    const text = list!.runs.map((r) => r.text).join('');
    expect(text).toContain('2.  Outer item');
    expect(text).toContain('◦  Nested bullet');
    expect(text).toContain('3.  Next outer');
  });
});
