import { expect, test } from 'bun:test';
import { foldDetails, parseDetails } from './details-block';
import { splitMarkdown } from './split-blocks';

const fold = (text: string) => foldDetails(splitMarkdown(text, null).blocks);

test('a section with blank lines is one block, the text around it stays apart', () => {
  const text = 'Before\n\n<details>\n<summary>More</summary>\n\nOne\n\n- two\n\n</details>\n\nAfter';
  const blocks = fold(text);
  expect(blocks).toHaveLength(3);
  expect(parseDetails(blocks[1])).toEqual({ summary: 'More', body: 'One\n\n- two', open: false, closed: true });
  expect(blocks[2]).toBe('After');
});

test('nested sections close with their own tag', () => {
  const blocks = fold('<details open><summary>A</summary>\n\n<details><summary>B</summary>\n\nx\n\n</details>\n\ny\n\n</details>\n\nz');
  expect(blocks).toHaveLength(2);
  const outer = parseDetails(blocks[0])!;
  expect(outer.open).toBe(true);
  expect(outer.body.endsWith('y')).toBe(true);
  expect(parseDetails(foldDetails(splitMarkdown(outer.body, null).blocks)[0])!.summary).toBe('B');
});

test('a section still streaming runs to the end, without its half tag', () => {
  const blocks = fold('<details>\n<summary>A</summary>\n\nOne\n\nTwo </det');
  expect(blocks).toHaveLength(1);
  expect(parseDetails(blocks[0])).toEqual({ summary: 'A', body: 'One\n\nTwo', open: false, closed: false });
});

test('a comment draws no block; code that shows the tag stays code', () => {
  expect(fold('a\n\n<!-- note -->\n\nb')).toEqual(['a', 'b']);
  expect(fold('```html\n<details>\n```')).toEqual(['```html\n<details>\n```']);
  const plain = ['one', 'two'];
  expect(foldDetails(plain)).toBe(plain);
});
