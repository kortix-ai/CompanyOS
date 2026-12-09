import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';

import { editInEditor, editorCommand } from './editor.ts';

test('the editor is $VISUAL, then $EDITOR, then vi; its arguments are kept', () => {
  expect(editorCommand({ VISUAL: 'code -w', EDITOR: 'nano' })).toEqual(['code', '-w']);
  expect(editorCommand({ EDITOR: 'nvim' })).toEqual(['nvim']);
  expect(editorCommand({})).toEqual(['vi']);
});

test('the draft goes to a file, the TUI suspends, and the edited file is the new draft', async () => {
  const calls: string[] = [];
  const renderer = { suspend: () => calls.push('suspend'), resume: () => calls.push('resume') };
  const edited = await editInEditor('first draft', renderer, async (_command, file) => {
    calls.push(`edit ${readFileSync(file, 'utf8')}`);
    writeFileSync(file, 'a longer prompt\nwith two lines\n\n');
    return 0;
  });
  expect(edited).toBe('a longer prompt\nwith two lines');
  expect(calls).toEqual(['suspend', 'edit first draft', 'resume']);
});

test('an editor that fails leaves the draft as it was and the TUI resumed', async () => {
  const calls: string[] = [];
  const renderer = { suspend: () => calls.push('suspend'), resume: () => calls.push('resume') };
  await expect(editInEditor('keep me', renderer, async () => 1)).rejects.toThrow('unchanged');
  expect(calls).toEqual(['suspend', 'resume']);
});
