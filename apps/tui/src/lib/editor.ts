/**
 * Write the prompt in an editor, OpenCode's flow (`editor.ts`): the draft goes
 * to a temp file, the TUI suspends, `$VISUAL` / `$EDITOR` (else `vi`) edits it
 * in this terminal, and the file comes back as the draft. A long prompt, a
 * pasted log to trim, a multi-paragraph brief: the editor you already use.
 */

import { spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The editor command, split like a shell would split a simple `$EDITOR` (`code -w`). */
export function editorCommand(env: Record<string, string | undefined> = process.env): string[] {
  const value = (env.VISUAL || env.EDITOR || 'vi').trim();
  return value.split(/\s+/).filter(Boolean);
}

export async function editInEditor(
  value: string,
  renderer: { suspend(): void; resume(): void },
  run: (command: string[], file: string) => Promise<number> = runEditor,
): Promise<string> {
  const file = join(tmpdir(), `kortix-prompt-${process.pid}-${Date.now()}.md`);
  await writeFile(file, value);
  renderer.suspend();
  try {
    const code = await run(editorCommand(), file);
    if (code !== 0) throw new Error(`The editor exited with code ${code}; the draft is unchanged`);
    return (await readFile(file, 'utf8')).replace(/\n+$/, '');
  } finally {
    await rm(file, { force: true }).catch(() => {});
    renderer.resume();
  }
}

function runEditor(command: string[], file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, [...command.slice(1), file], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
