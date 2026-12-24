import { afterAll, expect, test } from 'bun:test';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { computePorts } from '../lib';
import { supaWorkdir } from '../lib/registry';
import { renderSupabaseProject } from '../lib/supabase';

const worktree = mkdtempSync(join(tmpdir(), 'wt-render-'));
const name = `render-test-${process.pid}`;
let workdir = '';
afterAll(() => {
  rmSync(worktree, { recursive: true, force: true });
  if (workdir) rmSync(dirname(workdir), { recursive: true, force: true });
});

test('a --full-supabase project keeps email templates inside its root and uses its own Mailpit port', () => {
  const templates = join(worktree, 'supabase', 'templates');
  mkdirSync(templates, { recursive: true });
  copyFileSync(
    join(import.meta.dir, '../../../supabase/config.toml'),
    join(worktree, 'supabase', 'config.toml'),
  );
  const source = join(templates, 'confirmation.html');
  writeFileSync(source, 'original');

  const ports = computePorts(1);
  workdir = supaWorkdir(name);
  mkdirSync(join(workdir, 'supabase'), { recursive: true });
  symlinkSync(templates, join(workdir, 'supabase', 'templates'));
  const render = () => renderSupabaseProject(name, worktree, `kortix-wt-${name}`, ports);
  render();

  const config = Bun.TOML.parse(readFileSync(join(workdir, 'supabase', 'config.toml'), 'utf8'));
  expect(config.local_smtp).toMatchObject({ enabled: true, port: ports.sbInbucket });
  // `supabase start` cannot copy a symlinked folder into its container.
  expect(lstatSync(join(workdir, 'supabase', 'templates')).isDirectory()).toBe(true);
  const rendered = join(workdir, 'supabase', 'templates', 'confirmation.html');
  expect(realpathSync(rendered)).toBe(
    join(realpathSync(workdir), 'supabase', 'templates', 'confirmation.html'),
  );
  expect(readFileSync(rendered, 'utf8')).toBe('original');
  writeFileSync(source, 'updated');
  render();
  expect(readFileSync(rendered, 'utf8')).toBe('updated');
});
