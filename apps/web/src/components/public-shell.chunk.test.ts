import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/**
 * What every page downloads before it can hydrate: the client modules the root
 * layout and the marketing shell import statically. A signed-out landing pays
 * for all of it, so app-only code must sit behind a dynamic `import()`, which
 * this walk does not follow. One static import three files away brings all of
 * it back, and no file on the way looks wrong (KRTX-6110).
 */
const WEB = join(import.meta.dir, '../..');
const REPO = join(WEB, '../..');
const ENTRIES = ['src/app/[locale]/layout.tsx', 'src/app/[locale]/(public)/(marketing)/marketing-shell.tsx', 'instrumentation-client.ts'];

/** App-only modules, or the root of a heavy app-only subtree. */
const APP_ONLY = [
  'apps/web/src/lib/utils/reset-client-state.ts', // the SDK's session stores
  'apps/web/src/lib/device-caches.ts',
  'apps/web/src/lib/analytics/replay-text.ts',
  'apps/web/src/features/auth/mfa-step-up.tsx',
  'apps/web/src/features/auth/sso-required.tsx',
  'apps/web/src/components/turn-attention-badge.tsx',
  'packages/ui/src/internal/lib/web-notifications.ts',
  'packages/ui/src/internal/stores/file-preview-store.ts',
  'packages/ui/src/primitives/menu-base.tsx',
];

/** The bundler drops a barrel's unused exports, so the walk stops at one. */
const BARREL = /^packages\/[^/]+\/src\/(?:.+\/)?index\.tsx?$/;
const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) };

function staticGraph(): Map<string, string | null> {
  const cameFrom = new Map<string, string | null>();
  const queue: string[] = [];
  const add = (file: string, from: string | null) => {
    const id = relative(REPO, file);
    if (id.includes('node_modules') || cameFrom.has(id)) return;
    cameFrom.set(id, from);
    if (/\.tsx?$/.test(id) && !BARREL.test(id)) queue.push(id);
  };
  for (const entry of ENTRIES) add(join(WEB, entry), null);
  for (let id = queue.pop(); id; id = queue.pop()) {
    const file = join(REPO, id);
    for (const { path, kind } of transpilers[id.endsWith('.tsx') ? 'tsx' : 'ts'].scanImports(readFileSync(file, 'utf8'))) {
      if (kind !== 'import-statement' || /\.(css|json|svg|woff2)$/.test(path)) continue;
      if (path === 'zod') cameFrom.set('zod', id);
      let resolved: string;
      try {
        resolved = Bun.resolveSync(path, dirname(file));
      } catch {
        continue; // `server-only` and Next's own aliases
      }
      add(resolved, id);
    }
  }
  return cameFrom;
}

const graph = staticGraph();
const chain = (id: string | null | undefined): string[] => (id ? [...chain(graph.get(id)), id] : []);

test('the walk reaches the shell, through both packages', () => {
  expect(graph.has('apps/web/src/features/providers/auth-provider.tsx')).toBe(true);
  expect(graph.has('apps/web/src/components/home/navbar.tsx')).toBe(true);
  expect(graph.has('packages/ui/src/internal/branding/branding-provider.tsx')).toBe(true);
});

for (const id of [...APP_ONLY, 'zod']) {
  test(`${id} stays out of every page's first load`, () => {
    expect(chain(graph.has(id) ? id : null)).toEqual([]);
  });
}
