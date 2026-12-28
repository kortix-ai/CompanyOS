import { expect, test } from 'bun:test';

import { isLongMessage, personMarkdown } from './person-text';

test('plain words stay plain, also with a lone star, dash or hash', () => {
  for (const text of ['Hello there', '2 * 3 * 4', 'a - b', '#launch is the channel', '-5 degrees', 'one\ntwo']) expect(personMarkdown(text)).toBeNull();
});

test('a list, bold and code read as markdown, and line breaks stay', () => {
  expect(personMarkdown('Do this:\n- one\n- two')).toBe('Do this:  \n- one  \n- two');
  expect(personMarkdown('Use **bold** now')).toBe('Use **bold** now');
  expect(personMarkdown('Run `ls`\nthen stop')).toBe('Run `ls`  \nthen stop');
});

test('HTML and a hash stay what was typed; code is untouched', () => {
  expect(personMarkdown('# not a title\n- <b>x</b> and `<i>`')).toBe('\\# not a title  \n- &lt;b>x&lt;/b> and `<i>`');
  expect(personMarkdown('```\n# a\n<b>\n```')).toBe('```\n# a\n<b>\n```');
});

test('a message folds by its length or its lines', () => {
  expect(isLongMessage('short')).toBe(false);
  expect(isLongMessage('x'.repeat(901))).toBe(true);
  expect(isLongMessage(Array(13).fill('a').join('\n'))).toBe(true);
});
