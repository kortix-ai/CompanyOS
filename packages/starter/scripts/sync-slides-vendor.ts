/**
 * Copy the deck editor's export code into the kortix-slides skill.
 *
 * The skill runs in a sandbox without `apps/web`, so `scripts/deck.ts export --pptx` uses byte
 * copies of the editor's measure and pptx mapping (`deck-measure.ts`, `deck-export-pptx.ts`) and
 * every module they import. `src/__tests__/kortix-slides-vendor.test.ts` fails when a copy differs
 * from its source or the import closure changes. Fix it by running:
 *
 *   bun packages/starter/scripts/sync-slides-vendor.ts
 *
 * then `bun run packages/starter/scripts/generate-embedded.ts`.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..', '..');
export const DECK_SOURCE_DIR = join(REPO, 'apps', 'web', 'src', 'features', 'artifacts', 'deck');
export const DECK_VENDOR_DIR = join(import.meta.dir, '..', 'templates', 'managed', 'skills', 'kortix-slides', 'scripts', 'vendor', 'deck');
const ENTRIES = ['deck-measure.ts', 'deck-export-pptx.ts'];

/** The entries and every file they reach through relative imports, sorted. */
export function slidesVendorClosure(dir: string = DECK_SOURCE_DIR): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    const path = join(dir, file);
    if (!existsSync(path)) throw new Error(`${path} is imported but does not exist`);
    seen.add(file);
    const src = readFileSync(path, 'utf8');
    for (const m of src.matchAll(/\bfrom\s+['"](\.\/[^'"]+)['"]/g)) visit(`${m[1].slice(2).replace(/\.ts$/, '')}.ts`);
  };
  ENTRIES.forEach(visit);
  return [...seen].sort();
}

/** Replace the vendor folder with fresh copies. */
export function syncSlidesVendor(): string[] {
  const files = slidesVendorClosure();
  rmSync(DECK_VENDOR_DIR, { recursive: true, force: true });
  mkdirSync(DECK_VENDOR_DIR, { recursive: true });
  for (const f of files) writeFileSync(join(DECK_VENDOR_DIR, f), readFileSync(join(DECK_SOURCE_DIR, f)));
  return files;
}

export const vendoredFiles = (): string[] => (existsSync(DECK_VENDOR_DIR) ? readdirSync(DECK_VENDOR_DIR).sort() : []);

if (import.meta.main) {
  const files = syncSlidesVendor();
  process.stdout.write(`${files.length} file(s) copied to ${DECK_VENDOR_DIR}\n`);
}
