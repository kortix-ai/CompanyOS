/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): the config at a commit that reads as an earlier commit fails
 * closed when that earlier commit cannot be found.
 *
 * A commit whose root manifest is not YAML reads as the newest earlier commit
 * whose root is (`rootNotYaml` reads as `valid`). A commit whose `imports:` do
 * not resolve also declares what the newest earlier commit whose imports
 * resolve declares (`importGone` adds `resolved`). When the search for that
 * commit fails, or the read of the commit it found fails, a scoped-out member
 * reads no file at the commit, and the owner reads every file. The fixture:
 * `helpers/agent-skill-scope-commits.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { NOT_YAML, OLD_FILES, OLD_ROOT, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

const manifestIo = await import('../projects/manifest-io');
const configSource = await import('../projects/config-source');
const { logger } = await import('../lib/logger');

const ROOT = 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
const TEAM = 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n';

let w: ScopedCommits;
const restores: Array<() => void> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-walk-fails-http');
  w = await scopedCommits('agent-skill-scope-version-walk-fails', {
    valid: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT } },
    rootNotYaml: { files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML }, parent: 'valid' },
    resolved: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': TEAM } },
    importGone: { files: { ...OLD_FILES, 'kortix.yaml': ROOT }, parent: 'resolved' },
  });
});

afterEach(() => {
  while (restores.length) restores.pop()!();
});

afterAll(async () => {
  await w?.remove();
});

function walkFails(walk: 'lastGoodManifestCommit' | 'lastResolvedManifestCommit'): () => number {
  const spy = spyOn(manifestIo, walk).mockRejectedValue(new Error('synthetic history read outage'));
  const warn = spyOn(logger, 'warn');
  restores.push(() => spy.mockRestore(), () => warn.mockRestore());
  return () => warn.mock.calls.filter((call) => String(call[0]).startsWith('[resource-denier]')).length;
}

/** Every manifest read at `commit` fails; reads at other versions pass. */
function manifestReadFailsAt(commit: string): void {
  const real = configSource.configSourceFor;
  const spy = spyOn(configSource, 'configSourceFor').mockImplementation(((...args: Parameters<typeof real>) => {
    const source = real(...args);
    return new Proxy(source, {
      get(target, prop, receiver) {
        if (prop !== 'readManifestAt') return Reflect.get(target, prop, receiver);
        return (at: string, ...rest: unknown[]) => {
          if (at === w.shas[commit]) return Promise.reject(new Error('synthetic manifest read outage'));
          return (target.readManifestAt as (...a: unknown[]) => unknown).call(target, at, ...rest);
        };
      },
    });
  }) as typeof real);
  restores.push(() => spy.mockRestore());
}

async function expectNoFile(commit: string): Promise<void> {
  for (const path of ['prompts/writer.md', 'lib/skills/notes/SKILL.md', 'docs/guide.md']) {
    expect([commit, path, await w.read('OUT', path, commit)]).toEqual([commit, path, { status: 404, body: { error: 'File not found' } }]);
    const owner = await w.read('OWNER', path, commit);
    expect([commit, path, owner.status]).toEqual([commit, path, 200]);
  }
}

describe('the search for an earlier commit fails', () => {
  test('a commit whose root manifest is not YAML: a scoped-out member reads no file there', async () => {
    const warnings = walkFails('lastGoodManifestCommit');
    await expectNoFile('rootNotYaml');
    // One warn line for each of OUT's three reads.
    expect(warnings()).toBe(3);
  });

  test('a commit whose imports do not resolve: a scoped-out member reads no file there', async () => {
    const warnings = walkFails('lastResolvedManifestCommit');
    await expectNoFile('importGone');
    expect(warnings()).toBe(3);
  });

  test('a commit whose root manifest is not YAML, and the read of the earlier commit fails: a scoped-out member reads no file there', async () => {
    manifestReadFailsAt('valid');
    await expectNoFile('rootNotYaml');
  });

  test('a commit whose imports do not resolve, and the read of the earlier commit fails: a scoped-out member reads no file there', async () => {
    manifestReadFailsAt('resolved');
    await expectNoFile('importGone');
  });
});
