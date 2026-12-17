/**
 * Bakes single-weight Phosphor SVG path data for every icon in `lib/icons/index.ts`
 * into `lib/icons/paths.generated.ts`, eliminating the 364-file / ~612 KB eager
 * `phosphor-react-native` 6-weight import graph on cold start.
 *
 * Run: `bun scripts/bake-icons.ts` (from `apps/mobile`).
 *
 * Extracts:
 * - `DEFAULT_ICON_WEIGHT` (from `lib/icons/icon-config.ts`, currently `'regular'`)
 *   for every `withAppWeight(...)` icon in `lib/icons/index.ts`;
 * - the pinned weight for every `withFixedWeight(...)` icon in `lib/icons/index.ts`;
 * - `'fill'` for every icon in `STATIC_FILL_ICONS` (dynamic icon maps + common
 *   toggleable/status icons) PLUS any icon directly passed `weight="fill"` anywhere
 *   in the app source tree.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

type BakeWeight = 'thin' | 'light' | 'regular' | 'bold' | 'fill';
const VALID_WEIGHTS = new Set<BakeWeight>(['thin', 'light', 'regular', 'bold', 'fill']);

const MOBILE_ROOT = path.join(import.meta.dir, '..');
const INDEX_PATH = path.join(MOBILE_ROOT, 'lib/icons/index.ts');
const CONFIG_PATH = path.join(MOBILE_ROOT, 'lib/icons/icon-config.ts');
const OUT_PATH = path.join(MOBILE_ROOT, 'lib/icons/paths.generated.ts');
const SOURCE_DIRS = ['app', 'components', 'lib', 'hooks', 'stores', 'contexts', 'api', 'types'];

/**
 * Icons whose `'fill'` weight is baked in addition to any direct `weight="fill"`
 * JSX call sites discovered by scanning the source tree.
 *
 * Covers:
 * - dynamic icon tables rendered with `weight="fill"` (`file-icons.tsx` GLYPHS,
 *   `toast.tsx` typeIcon, `genui/components/inline.tsx` CALLOUT,
 *   `SessionErrorBanner.tsx` StatusTile -> `error-row.tsx`);
 * - common toggleable/status glyphs for safe future `weight="fill"` overrides.
 */
const STATIC_FILL_ICONS = [
  // Dynamic status / toast / callout / error-banner / filter / folder / media glyphs
  'CheckCircle',
  'CreditCard',
  'Folder',
  'Funnel',
  'Info',
  'Key',
  'Lightning',
  'Play',
  'Prohibit',
  'Star',
  'Warning',
  'WarningCircle',
  'XCircle',
  // components/files/file-icons.tsx GLYPHS (all 35 entries)
  'Certificate',
  'Database',
  'File',
  'FileArchive',
  'FileAudio',
  'FileC',
  'FileCode',
  'FileCpp',
  'FileCss',
  'FileCsv',
  'FileDoc',
  'FileHtml',
  'FileImage',
  'FileIni',
  'FileJpg',
  'FileJs',
  'FileJsx',
  'FileLock',
  'FileMd',
  'FilePdf',
  'FilePng',
  'FilePpt',
  'FilePy',
  'FileRs',
  'FileSql',
  'FileSvg',
  'FileTs',
  'FileTsx',
  'FileTxt',
  'FileVideo',
  'FileVue',
  'FileXls',
  'FileZip',
  'GitBranch',
  'TerminalWindow',
  // Common toggleable / status / media glyphs (safety net)
  'Bell',
  'CheckSquare',
  'Circle',
  'FileText',
  'FolderOpen',
  'Lock',
  'Moon',
  'Pause',
  'PushPin',
  'PushPinSlash',
  'Question',
  'ShieldCheck',
  'ShieldWarning',
  'Sparkle',
  'Square',
  'StopCircle',
  'Sun',
] as const;

function resolvePhosphorDefsDir(): string {
  const local = path.join(MOBILE_ROOT, 'node_modules/phosphor-react-native/src/defs');
  if (existsSync(local)) return local;
  const req = createRequire(path.join(MOBILE_ROOT, 'package.json'));
  const pkgPath = req.resolve('phosphor-react-native/package.json');
  const resolved = path.join(path.dirname(pkgPath), 'src/defs');
  if (!existsSync(resolved)) {
    throw new Error(`Could not find phosphor-react-native/src/defs at ${resolved}`);
  }
  return resolved;
}

function readDefaultWeight(): BakeWeight {
  const src = readFileSync(CONFIG_PATH, 'utf8');
  const match = src.match(/export\s+const\s+DEFAULT_ICON_WEIGHT\b[^=]*=\s*['"](\w+)['"]/);
  if (!match) {
    throw new Error(`Could not parse DEFAULT_ICON_WEIGHT from ${CONFIG_PATH}`);
  }
  const weight = match[1] as BakeWeight;
  if (!VALID_WEIGHTS.has(weight)) {
    throw new Error(`Unsupported DEFAULT_ICON_WEIGHT "${weight}" in ${CONFIG_PATH}`);
  }
  return weight;
}

function parseRegistry(defaultWeight: BakeWeight): {
  glyphs: string[];
  weightsByGlyph: Map<string, Set<BakeWeight>>;
} {
  const src = readFileSync(INDEX_PATH, 'utf8');
  const weightsByGlyph = new Map<string, Set<BakeWeight>>();

  const add = (glyph: string, weight: BakeWeight) => {
    let set = weightsByGlyph.get(glyph);
    if (!set) {
      set = new Set();
      weightsByGlyph.set(glyph, set);
    }
    set.add(weight);
  };

  for (const m of src.matchAll(/^export\s+const\s+\w+\s*=\s*withAppWeight\(\s*['"](\w+)['"]\s*,/gm)) {
    add(m[1]!, defaultWeight);
  }

  for (const m of src.matchAll(
    /^export\s+const\s+\w+\s*=\s*withFixedWeight\(\s*['"](\w+)['"]\s*,\s*['"](\w+)['"]\s*,/gm,
  )) {
    const glyph = m[1]!;
    const weight = m[2] as BakeWeight;
    if (!VALID_WEIGHTS.has(weight)) {
      throw new Error(`Unsupported withFixedWeight "${weight}" for "${glyph}" in ${INDEX_PATH}`);
    }
    add(glyph, weight);
  }

  if (weightsByGlyph.size === 0) {
    throw new Error(`No withAppWeight/withFixedWeight entries found in ${INDEX_PATH}`);
  }

  const glyphs = [...weightsByGlyph.keys()].sort();
  return { glyphs, weightsByGlyph };
}

/**
 * Scans the mobile source tree for direct `weight="fill"` (or conditional `'fill'`)
 * usages on icons imported from `@/lib/icons` and returns their Phosphor glyph names.
 */
function scanDirectFillGlyphs(registryGlyphs: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();

  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.relative(MOBILE_ROOT, fullPath) === 'lib/icons') continue;
        walk(fullPath);
        continue;
      }
      if (!/\.(tsx?|jsx?)$/.test(entry.name) || /\.test\.(tsx?|jsx?)$/.test(entry.name)) continue;

      const source = readFileSync(fullPath, 'utf8');
      if (!source.includes('weight=')) continue;

      // Map local identifier -> Phosphor glyph name (e.g. `FunnelIcon as Funnel` -> `Funnel -> Funnel`).
      const localToGlyph = new Map<string, string>();
      for (const imp of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@\/lib\/icons['"]/g)) {
        for (const raw of imp[1]!.split(',')) {
          const item = raw.trim().replace(/^type\s+/, '');
          if (!item) continue;
          const [exported, alias] = item.split(/\s+as\s+/).map((s) => s.trim());
          if (!exported || !exported.endsWith('Icon')) continue;
          const glyph = exported.slice(0, -4);
          if (registryGlyphs.has(glyph)) {
            localToGlyph.set(alias || exported, glyph);
          }
        }
      }
      if (localToGlyph.size === 0) continue;

      // Match `<LocalIdent ... weight="fill"` or `<Icon ... as={LocalIdent} ... weight="fill"` (either prop order).
      for (const tag of source.matchAll(/<([A-Z]\w*)\b([^>]*?\bweight=(?:"fill"|'fill'|\{[^}]*['"]fill['"][^}]*\})[^>]*?)>/gs)) {
        const tagName = tag[1]!;
        const attrs = tag[2]!;
        const directGlyph = localToGlyph.get(tagName);
        if (directGlyph) {
          found.add(directGlyph);
          continue;
        }
        if (tagName === 'Icon') {
          const asMatch = attrs.match(/\bas=\{(\w+)\}/);
          const asGlyph = asMatch ? localToGlyph.get(asMatch[1]!) : undefined;
          if (asGlyph) found.add(asGlyph);
        }
      }
    }
  };

  for (const dir of SOURCE_DIRS) walk(path.join(MOBILE_ROOT, dir));
  return found;
}

function extractWeightPaths(defsDir: string, glyph: string, weight: BakeWeight): string | string[] {
  const defPath = path.join(defsDir, `${glyph}.tsx`);
  if (!existsSync(defPath)) {
    throw new Error(`Missing Phosphor definition file for "${glyph}": ${defPath}`);
  }
  const src = readFileSync(defPath, 'utf8');
  const blockRe = new RegExp(`\\[\\s*['"]${weight}['"],\\s*<>([\\s\\S]*?)</>,\\s*\\]`);
  const blockMatch = src.match(blockRe);
  if (!blockMatch) {
    throw new Error(`Could not find weight "${weight}" in ${defPath}`);
  }

  const inner = blockMatch[1]!.trim();
  const pathRe = /<Path\s+d="([^"]+)"\s*\/>/g;
  const paths = [...inner.matchAll(pathRe)].map((m) => m[1]!);
  const leftover = inner.replace(pathRe, '').trim();
  if (paths.length === 0 || leftover.length > 0) {
    throw new Error(
      `Unsupported SVG primitives in ${defPath} [${weight}]. Leftover content: ${leftover || '(empty)'}`,
    );
  }
  return paths.length === 1 ? paths[0]! : paths;
}

function main() {
  const defsDir = resolvePhosphorDefsDir();
  const defaultWeight = readDefaultWeight();
  const { glyphs, weightsByGlyph } = parseRegistry(defaultWeight);
  const registrySet = new Set(glyphs);

  const fillGlyphs = new Set<string>();
  for (const name of STATIC_FILL_ICONS) {
    if (registrySet.has(name)) fillGlyphs.add(name);
  }
  for (const name of scanDirectFillGlyphs(registrySet)) {
    fillGlyphs.add(name);
  }
  for (const name of fillGlyphs) {
    weightsByGlyph.get(name)?.add('fill');
  }

  // Group glyphs by weight in deterministic order: defaultWeight first, then 'fill', then any others.
  const weightOrder: BakeWeight[] = [defaultWeight];
  if (!weightOrder.includes('fill')) weightOrder.push('fill');
  for (const set of weightsByGlyph.values()) {
    for (const w of set) {
      if (!weightOrder.includes(w)) weightOrder.push(w);
    }
  }

  const byWeight = new Map<BakeWeight, Array<[string, string | string[]]>>();
  for (const weight of weightOrder) {
    const entries: Array<[string, string | string[]]> = [];
    for (const glyph of glyphs) {
      if (weightsByGlyph.get(glyph)?.has(weight)) {
        entries.push([glyph, extractWeightPaths(defsDir, glyph, weight)]);
      }
    }
    if (entries.length > 0) byWeight.set(weight, entries);
  }

  const lines: string[] = [
    '// GENERATED by scripts/bake-icons.ts. Do not edit.',
    '// Run `bun scripts/bake-icons.ts` after changing lib/icons/index.ts or lib/icons/icon-config.ts.',
    '',
    'export type IconPathData = string | readonly string[];',
    '',
    'export type IconGlyphName =',
    ...glyphs.map((g) => `  | '${g}'`),
    ';',
    '',
    'export const ICON_PATHS: Readonly<Partial<Record<string, Readonly<Partial<Record<IconGlyphName, IconPathData>>>>>> = {',
  ];

  for (const [weight, entries] of byWeight) {
    lines.push(`  ${weight}: {`);
    for (const [glyph, data] of entries) {
      const value =
        typeof data === 'string'
          ? JSON.stringify(data)
          : `[${data.map((d) => JSON.stringify(d)).join(', ')}]`;
      lines.push(`    ${glyph}: ${value},`);
    }
    lines.push('  },');
  }

  lines.push('};', '');

  const output = lines.join('\n');
  writeFileSync(OUT_PATH, output, 'utf8');

  const summary = [...byWeight.entries()].map(([w, e]) => `${w}=${e.length}`).join(', ');
  console.log(
    `wrote ${path.relative(MOBILE_ROOT, OUT_PATH)}: ${glyphs.length} glyphs (${summary}), ${output.length} bytes (${(output.length / 1024).toFixed(1)} KB)`,
  );
}

main();
