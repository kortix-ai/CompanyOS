/** "Copy message": the formatting a document receives. */
import { expect, test } from 'bun:test';

import { formattedHtml } from './formatted-text';

test('marks become formatting', () => {
  expect(formattedHtml('The **new** chart')).toBe('<p>The <strong>new</strong> chart</p>');
  expect(formattedHtml('- one\n- two')).toContain('<li>one</li>');
  expect(formattedHtml('[Docs](https://example.test/a)')).toContain('<a href="https://example.test/a">Docs</a>');
});

test('a typed new line and a typed tag stay as typed', () => {
  expect(formattedHtml('one\ntwo')).toMatch(/^<p>one<br>\s*two<\/p>$/);
  expect(formattedHtml('use <Button> here')).toMatch(/&#x3C;Button>|&lt;Button&gt;/);
  expect(formattedHtml('```\na\nb\n```')).toContain('a\nb');
});

test('a script link is not a link', () => {
  expect(formattedHtml('[x](javascript:alert(1))')).not.toContain('javascript');
});
