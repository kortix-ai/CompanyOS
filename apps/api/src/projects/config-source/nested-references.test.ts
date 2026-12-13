/**
 * The paths config files name inside themselves (Drive-style Access Plan
 * A4.9, AD49): an eval suite's job file, a Postman spec's files, and the
 * imports of tool and pi package modules. A fake version (`files`) serves
 * every read. Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { MAX_NESTED_MODULES, NestedCheckTooLargeError, nestedContentDeclarations, nestedInputsTouched, type NestedFiles } from './nested-references';

/** A version that holds `tree`: reads answer its text (null when absent), listings its paths. */
function version(tree: Record<string, string>): NestedFiles & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: async (path) => (reads.push(path), tree[path] ?? null),
    list: async (folder, recursive) => {
      const under = folder ? `${folder}/` : '';
      return Object.keys(tree).filter((path) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/')));
    },
  };
}
const pairs = (refs: Array<{ key: string; path: string; value: string }>) => refs.map(({ key, path, value }) => `${key} ${path} ${value}`);

describe('an eval suite config file', () => {
  test('its tasks and datasets that are content: keyed by the suite, a remote source and a config path left out', async () => {
    const files = version({
      'evals/job.yaml': 'tasks:\n  - memory/tasks\n  - path: evals/tasks\n  - path: x\n    git_url: https://example.test/t.git\ndatasets:\n  - path: apps/site/data\n',
    });
    const refs = await nestedContentDeclarations({ evals: { nightly: { config: 'evals/job.yaml' } } }, files);
    expect(pairs(refs)).toEqual(['evals.nightly.config.datasets apps/site/data apps/site/data', 'evals.nightly.config.tasks memory/tasks memory/tasks']);
  });

  test('a JSON job file, a job file that does not parse and one that is missing', async () => {
    const files = version({ 'evals/job.json': '{"tasks": ["memory/x"]}', 'evals/bad.yaml': 'tasks: [\n' });
    const raw = { evals: { a: { config: 'evals/job.json' }, b: { config: 'evals/bad.yaml' }, c: { config: 'evals/none.yaml' } } };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual(['evals.a.config.tasks memory/x memory/x']);
  });
});

describe('a Postman spec', () => {
  const INDEX = 'apis[] = {"apiId":"a1"}\n';
  const ENTITY = (file: string) => `[config.relations.apiDefinition]\nfiles[] = {"path":"${file}"}\n\n[config.relations.apiDefinition.metaData]\ntype = openapi:3\nrootFiles[] = ${file}\n`;

  test('an index whose definition file is content: named, and never read', async () => {
    const files = version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('memory/api.yaml'), 'memory/api.yaml': 'openapi: 3.0.0\n' });
    const raw = { connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }] };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual(['connectors.crm.spec.files memory/api.yaml memory/api.yaml']);
    expect(files.reads).not.toContain('memory/api.yaml');
  });

  test('an index whose files are config: nothing; an OpenAPI connector is not read as Postman', async () => {
    const files = version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('specs/api.yaml'), 'specs/api.yaml': 'openapi: 3.0.0\ninfo: {title: x, version: "1"}\npaths: {}\n' });
    expect(await nestedContentDeclarations({ connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }] }, files)).toEqual([]);
    expect(await nestedContentDeclarations({ connectors: [{ slug: 'crm', provider: 'openapi', spec: '.postman/api' }] }, version({ '.postman/api': INDEX, '.postman/api_a1': ENTITY('memory/a.yaml') }))).toEqual([]);
  });
});

describe('module imports of tools and pi packages', () => {
  test('a relative import into content, followed through a config module; a workspace and a Drive path', async () => {
    const files = version({
      'tools/lookup.ts': "import { helper } from './lib/helper';\nimport data from '../memory/data.json';\nexport default helper;\n",
      'tools/lib/helper.ts': "export { x } from '../../apps/site/x.ts';\nexport const helper = 1;\n",
      'extensions/audit.ts': "import '/workspace/memory/hook.ts';\nimport '/drives/team/plan.ts';\nimport 'zod';\n",
    });
    const raw = { tools: { lookup: 'tools/lookup.ts' }, extensions: { audit: { pi: 'extensions/audit.ts' } } };
    expect(pairs(await nestedContentDeclarations(raw, files))).toEqual([
      'extensions.audit.pi.imports /drives/team/plan.ts /drives/team/plan.ts',
      'extensions.audit.pi.imports memory/hook.ts /workspace/memory/hook.ts',
      'tools.lookup.imports apps/site/x.ts ../../apps/site/x.ts',
      'tools.lookup.imports memory/data.json ../memory/data.json',
    ]);
  });

  test('a pi package folder: each module in it; config imports, a package and a missing module: nothing', async () => {
    const files = version({
      'extensions/pkg/index.ts': "import './util';\nimport 'node:fs';\n",
      'extensions/pkg/util.ts': "import '../../memory/x';\n",
      'tools/clean.ts': "import { y } from './lib/y.js';\nimport './gone';\n",
      'tools/lib/y.ts': 'export const y = 1;\n',
    });
    expect(pairs(await nestedContentDeclarations({ extensions: { pkg: { pi: { source: 'extensions/pkg' } } } }, files))).toEqual(['extensions.pkg.pi.imports memory/x ../../memory/x']);
    expect(await nestedContentDeclarations({ tools: { clean: 'tools/clean.ts' } }, files)).toEqual([]);
  });

  test('an import cycle ends', async () => {
    const files = version({ 'tools/a.ts': "import './b';\n", 'tools/b.ts': "import './a';\nimport '../memory/z';\n" });
    expect(pairs(await nestedContentDeclarations({ tools: { a: 'tools/a.ts' } }, files))).toEqual(['tools.a.imports memory/z ../memory/z']);
  });
});

/**
 * A chain of `count` tool modules, `tools/m000.ts` → `tools/m001.ts` → …; the
 * last imports `../memory/helper.ts`, workspace content.
 */
function chain(count: number): Record<string, string> {
  const name = (i: number) => `m${String(i).padStart(3, '0')}`;
  const tree: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    tree[`tools/${name(i)}.ts`] = i + 1 < count ? `import './${name(i + 1)}.ts';\n` : "import { helper } from '../memory/helper.ts';\nexport default helper;\n";
  }
  return tree;
}

describe('the module bound fails closed (A4.9 round 2)', () => {
  test(`${MAX_NESTED_MODULES} modules: every one is checked, and the import of the last into content is found`, async () => {
    const refs = await nestedContentDeclarations({ tools: { chain: 'tools/m000.ts' } }, version(chain(MAX_NESTED_MODULES)));
    expect(pairs(refs)).toEqual(['tools.chain.imports memory/helper.ts ../memory/helper.ts']);
  });

  test(`${MAX_NESTED_MODULES + 1} modules: NestedCheckTooLargeError naming the bound and the first module not checked, with what was found before it`, async () => {
    const files = version(chain(MAX_NESTED_MODULES + 1));
    const error = await nestedContentDeclarations({ tools: { chain: 'tools/m000.ts' } }, files).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(NestedCheckTooLargeError);
    const tooLarge = error as NestedCheckTooLargeError;
    expect([tooLarge.bound, tooLarge.module, tooLarge.found]).toEqual([MAX_NESTED_MODULES, 'tools/m500.ts', []]);
    expect(tooLarge.message).toContain('500');
    expect(tooLarge.message).toContain('tools/m500.ts');
  });

  test('a module two tools share counts once: two roots over the same 500 modules are checked', async () => {
    const refs = await nestedContentDeclarations({ tools: { a: 'tools/m000.ts', b: 'tools/m001.ts' } }, version(chain(MAX_NESTED_MODULES)));
    expect(pairs(refs)).toEqual(['tools.a.imports memory/helper.ts ../memory/helper.ts', 'tools.b.imports memory/helper.ts ../memory/helper.ts']);
  });
});

describe('nestedInputsTouched: a change that writes none of the inputs reads nothing more', () => {
  const raw = {
    evals: { nightly: { config: 'evals/job.yaml' } },
    connectors: [{ slug: 'crm', provider: 'postman', spec: '.postman/api' }],
    tools: { lookup: 'tools/lookup.ts' },
  };
  test.each([
    [['evals/job.yaml'], true],
    [['.postman/api_a1'], true],
    [['tools/lib/x.ts'], true],
    [['skills/x/helper.mjs'], true],
    [['agents/b.yaml', 'skills/x/SKILL.md', 'kortix.yaml', 'workflows/daily.md'], false],
  ])('%j: %p', (written, touched) => {
    expect(nestedInputsTouched(raw, written as string[])).toBe(touched as boolean);
  });
});
