/**
 * What a config path is (Config Volume Plan P3.2): the files that move to the
 * config volume. Everything else is workspace content (plan task P6.1).
 */
import { describe, expect, test } from 'bun:test';
import { configReferences, isConfigPath } from './config-paths';

const config = (paths: string[], rules?: Parameters<typeof isConfigPath>[1]) => paths.filter((p) => !isConfigPath(p, rules));
const content = (paths: string[], rules?: Parameters<typeof isConfigPath>[1]) => paths.filter((p) => isConfigPath(p, rules));

describe('isConfigPath', () => {
  test('every fixed class of config path is config', () => {
    expect(
      config([
        'kortix.yaml',
        'kortix.yml',
        'kortix.toml',
        'AGENTS.md',
        'CLAUDE.md',
        'agents/worker.md',
        'agents/team/lead.md',
        'skills/notes/SKILL.md',
        'skills/notes/assets/logo.png',
        'workflows/nightly.yaml',
        'tools/search.ts',
        'evals/smoke/task.toml',
        'prompts/review.md',
        'commands/ship.md',
        'connectors/crm.yaml',
        'triggers/daily.yml',
        'triggers/team/weekly.yaml',
        'harnesses/opencode/opencode.json',
        '.kortix/opencode/agents/old.md',
        'team.yaml',
        'LOUD.YML',
        'Dockerfile',
        'Dockerfile.dev',
        'api.Dockerfile',
        'docker/Dockerfile',
        'infra/base/Dockerfile.gpu',
      ]),
    ).toEqual([]);
  });

  test('memory/, apps/<slug>/ and every other file are not config', () => {
    expect(
      content([
        'memory/notes.md',
        'memory/agents/worker.md',
        'memory/kortix.yaml',
        'memory/Dockerfile',
        'apps/site/Dockerfile',
        'apps/site/kortix.yaml',
        'apps/site/agents/a.md',
        'apps/site/src/index.ts',
        'apps/readme.yaml',
        'README.md',
        'docs/agents/a.md',
        'config/team.yaml',
        'src/index.ts',
        'data/report.csv',
        '.kortix/settings.json',
        'harnesses/pi/config.json',
        'NotADockerfile',
        '.Dockerfile',
        'Dockerfiles/readme.md',
      ]),
    ).toEqual([]);
  });

  test('matching is case-sensitive, as git paths and every config reader are', () => {
    expect(content(['Agents/worker.md', 'SKILLS/notes/SKILL.md', 'agents.md', 'AGENTS.MD', 'claude.md', 'Kortix.toml', 'dockerfile', 'Memory/notes.md'])).toEqual([]);
    // A root yaml is config whatever its case; a `Memory/` folder is not memory/.
    expect(isConfigPath('Kortix.YAML')).toBe(true);
  });

  test('a leading / or ./ is ignored; a path that names no file or climbs is not config', () => {
    expect(config(['/kortix.yaml', './kortix.yaml', '/agents/worker.md', '//skills/notes/SKILL.md', './Dockerfile'])).toEqual([]);
    expect(content(['', '/', './', 'agents/', 'agents/../README.md', 'agents/./worker.md', 'agents//worker.md', '/memory/notes.md', './apps/site/Dockerfile'])).toEqual([]);
  });

  test('a custom manifest_path: its stem as yaml, yml or toml is the manifest, wherever it sits', () => {
    const rules = { manifestPath: 'config/kortix.yaml' };
    expect(config(['config/kortix.yaml', 'config/kortix.yml', 'config/kortix.toml', 'kortix.yaml'], rules)).toEqual([]);
    expect(content(['config/other.yaml', 'config/kortix.json', 'kortix.toml'], rules)).toEqual([]);
    expect(isConfigPath('config/kortix.yml', { manifestPath: '/config/kortix.toml' })).toBe(true);
    expect(isConfigPath('setup/team.yml', { manifestPath: 'setup/team.yml' })).toBe(true);
    // A manifest_path inside apps/<slug>/ or memory/ is still never config.
    expect(isConfigPath('apps/site/kortix.yaml', { manifestPath: 'apps/site/kortix.yaml' })).toBe(false);
  });
});

describe('configReferences', () => {
  const raw = {
    imports: ['setup/team.yaml'],
    agents: {
      writer: { prompt_file: 'docs/prompts/writer.md' },
      noter: { prompt_file: 'memory/prompt.md' },
      bad: { prompt_file: '../outside.md' },
      inline: { prompt: 'Write.' },
    },
    commands: { ship: { prompt_file: './docs/commands/ship.md' } },
    skills: { research: 'library/research', escape: '/etc/skills' },
    tools: { lookup: 'lib/lookup.ts' },
    environments: { base: { dockerfile: 'docker/base.containerfile' }, plain: { image: 'ubuntu:24.04' } },
    connectors: [
      { slug: 'crm', provider: 'openapi', spec: 'specs/crm.json' },
      { slug: 'web', provider: 'openapi', spec: 'https://example.test/openapi.json' },
    ],
    evals: {
      nightly: { config: 'qa/nightly.yaml', datasets: ['qa/tasks', { path: 'qa/more' }, { name: 'registry-set' }] },
      quick: { tasks: 'qa/quick' },
    },
  };
  const refs = configReferences(raw, ['kortix.yaml', 'setup/team.yaml']);
  const rules = { references: refs };

  test('collects the files and folders the manifest names', () => {
    expect([...refs.files].sort()).toEqual([
      'docker/base.containerfile',
      'docs/commands/ship.md',
      'docs/prompts/writer.md',
      'kortix.yaml',
      'lib/lookup.ts',
      'memory/prompt.md',
      'qa/nightly.yaml',
      'setup/team.yaml',
      'specs/crm.json',
    ]);
    expect([...refs.folders].sort()).toEqual(['library/research', 'qa/more', 'qa/quick', 'qa/tasks']);
  });

  test('a named file, and a file under a named folder, is config; a URL, an unsafe path and memory/ are not', () => {
    expect(
      config(
        [
          'docs/prompts/writer.md',
          'docs/commands/ship.md',
          'library/research/SKILL.md',
          'library/research/img/chart.png',
          'lib/lookup.ts',
          'docker/base.containerfile',
          'specs/crm.json',
          'qa/nightly.yaml',
          'qa/tasks/t1/task.toml',
          'qa/more/t2/instruction.md',
          'qa/quick/t3/tests/test.sh',
          'setup/team.yaml',
        ],
        rules,
      ),
    ).toEqual([]);
    expect(content(['docs/prompts/other.md', 'library/researcher/SKILL.md', 'library/research', 'memory/prompt.md', 'outside.md', 'etc/skills/x', 'qa/tasks-old/t.toml'], rules)).toEqual([]);
  });

  test('a manifest that names nothing adds nothing', () => {
    expect(configReferences({})).toEqual({ files: new Set(), folders: [] });
    expect(configReferences({ agents: 'not a map', skills: ['x'], evals: { s: 'nope' } }).folders).toEqual([]);
  });
});
