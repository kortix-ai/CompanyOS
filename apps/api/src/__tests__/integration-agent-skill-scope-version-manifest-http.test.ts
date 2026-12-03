/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit hides an agent's or a skill's files at the
 * paths the manifest of that commit names, read as the head config reads a
 * manifest, also when the manifest does not resolve whole.
 *
 * The head declares the `writer` prompt at `agents/writer.md`, the `notes`
 * skill at `skills/notes/`, and the first Kortix skill (K) at `tools/<K>/`.
 * Each other commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`) and a folder `skills/<K>/` that its manifest does not
 * name:
 * - `missing`: the manifest names the old paths and imports a file the
 *   commit does not hold;
 * - `notYaml`: the same, and the imported file is not YAML;
 * - `rootNotYaml`: the manifest is not YAML;
 * - `none`: no manifest.
 * IN is granted `writer`, `notes` and K; OUT none of them.
 * - At `missing` and `notYaml`, OUT reads neither old path: the root names
 *   them, as the head config reads a root whose imports fail.
 * - At every commit, OUT does not read `skills/<K>/SKILL.md`: the commit does
 *   not name K, so K is the Kortix skill there, as the head config lists it.
 * - IN and the owner read every file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scopedProject, type ScopedProject, type Who } from './helpers/agent-skill-scope-workspace';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';
import { listManagedSkills } from '../skills/catalog';

const K = listManagedSkills()[0]!.name;
const skillFile = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`;
const HEAD_FILES = {
  'kortix.yaml': `default_agent: editor\nagents:\n  writer:\n    prompt_file: agents/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: skills/notes\n  ${K}: tools/${K}\n`,
  'agents/writer.md': 'You write. Head prompt.\n',
  'agents/editor.md': 'You edit.\n',
  'skills/notes/SKILL.md': skillFile('notes'),
  [`tools/${K}/SKILL.md`]: skillFile(K),
};
const OLD_ROOT = 'default_agent: editor\nagents:\n  writer:\n    prompt_file: prompts/writer.md\n  editor:\n    prompt_file: agents/editor.md\nskills:\n  notes: lib/skills/notes\n';
const IMPORTS = 'imports:\n  - shared/team.yaml\n';
/** The files of each commit besides its manifest. */
const OLD_FILES: Record<string, string> = {
  'prompts/writer.md': 'You write. Old private prompt.\n',
  'lib/skills/notes/SKILL.md': skillFile('notes'),
  'agents/editor.md': 'You edit.\n',
  [`skills/${K}/SKILL.md`]: skillFile(K),
  'docs/guide.md': 'A guide.\n',
};
type Commit = 'missing' | 'notYaml' | 'rootNotYaml' | 'none';
const COMMITS: Record<Commit, Record<string, string>> = {
  missing: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS },
  notYaml: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS, 'shared/team.yaml': 'agents: [unclosed\n' },
  rootNotYaml: { ...OLD_FILES, 'kortix.yaml': 'agents: [unclosed\n' },
  none: OLD_FILES,
};

let upstream: LocalGitUpstream;
let w: ScopedProject;
const shas = {} as Record<Commit, string>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-manifest-http');
  upstream = createLocalGitUpstream('agent-skill-scope-version-manifest', HEAD_FILES);
  const work = join(dirname(upstream.repoUrl), 'work-2');
  execFileSync('git', ['clone', '-q', upstream.repoUrl, work], { stdio: 'pipe' });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
  // Each commit is a branch off the head whose tree is exactly its files.
  for (const [name, files] of Object.entries(COMMITS) as Array<[Commit, Record<string, string>]>) {
    // `-B` from `main`, then the whole tree replaced: the commit holds exactly `files`.
    git('checkout', '-q', '-B', name, 'main');
    git('rm', '-rq', '.');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
    git('add', '-A');
    git('commit', '-q', '-m', name);
    shas[name] = git('rev-parse', 'HEAD');
  }
  git('push', '-q', 'origin', ...Object.keys(COMMITS));
  w = await scopedProject('agent-skill-scope-version-manifest', upstream.repoUrl, [['agent', 'writer'], ['skill', 'notes'], ['skill', K]]);
});

afterAll(async () => {
  await w?.remove();
  upstream?.remove();
});

const read = (who: Who, path: string, commit: Commit) => w.jsonAs(who, `/files/content?path=${path}&ref=${shas[commit]}`);

/** OUT gets 404 for `path` at `commit`; IN and the owner get the file. A file no resource names stays readable to OUT. */
async function expectHidden(commit: Commit, path: string) {
  expect([commit, path, await read('OUT', path, commit)]).toEqual([commit, path, { status: 404, body: { error: 'File not found' } }]);
  for (const who of ['IN', 'OWNER'] as const) {
    const res = await read(who, path, commit);
    expect([commit, path, who, res.status, res.body.content]).toEqual([commit, path, who, 200, COMMITS[commit][path]]);
  }
  expect([commit, (await read('OUT', 'docs/guide.md', commit)).status]).toEqual([commit, 200]);
}

describe('a commit whose imports do not resolve', () => {
  test('an import the commit does not hold: the skill folder the root declares is hidden', async () => {
    await expectHidden('missing', 'lib/skills/notes/SKILL.md');
  });

  test("an import the commit does not hold: the agent's prompt file the root declares is hidden", async () => {
    await expectHidden('missing', 'prompts/writer.md');
  });

  test("an imported file that is not YAML: the skill folder and the agent's prompt file the root declares are hidden", async () => {
    await expectHidden('notYaml', 'lib/skills/notes/SKILL.md');
    await expectHidden('notYaml', 'prompts/writer.md');
  });
});

describe('a Kortix skill at a commit that does not name it', () => {
  test('its folder is hidden at a commit with a manifest, with a root that is not YAML, and with no manifest', async () => {
    for (const commit of ['missing', 'rootNotYaml', 'none'] as const) await expectHidden(commit, `skills/${K}/SKILL.md`);
  });
});
