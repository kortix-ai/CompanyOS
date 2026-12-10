import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DECK_SOURCE_DIR, DECK_VENDOR_DIR, slidesVendorClosure, vendoredFiles } from '../../scripts/sync-slides-vendor';

const FIX = 'run `bun packages/starter/scripts/sync-slides-vendor.ts`, then regenerate embedded.generated.json';

describe('kortix-slides vendored deck export code', () => {
  test('the vendor folder holds exactly the import closure of the editor exporter', () => {
    const closure = slidesVendorClosure();
    expect(closure).toContain('deck-measure.ts');
    expect(closure).toContain('deck-export-pptx.ts');
    expect(vendoredFiles(), FIX).toEqual(closure);
  });

  test('every vendored file is a byte copy of its apps/web source', () => {
    const stale = slidesVendorClosure().filter(
      (f) => !readFileSync(join(DECK_SOURCE_DIR, f)).equals(readFileSync(join(DECK_VENDOR_DIR, f))),
    );
    expect(stale, FIX).toEqual([]);
  });
});
