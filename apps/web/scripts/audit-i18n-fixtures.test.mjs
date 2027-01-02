import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { locales } from '../src/i18n/catalog.mjs';

const audit = fileURLToPath(new URL('./audit-i18n.mjs', import.meta.url));
const ui = '../../packages/ui/src';

function createProject(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'audit-i18n-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'apps/web');
  const write = (file, source) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), source);
  };
  mkdirSync(path.join(cwd, ui), { recursive: true });
  const catalog = { hardcodedUi: { ok: 'Hello' }, url: 'https://example.com' };
  for (const locale of locales) write(`translations/${locale}.json`, JSON.stringify(catalog));
  const run = () => spawnSync(process.execPath, [audit, '--max-hardcoded=0', '--json=report.json'], {
    cwd, encoding: 'utf8',
  });
  return { write, run, readReport: () => JSON.parse(readFileSync(path.join(cwd, 'report.json'), 'utf8')) };
}

test('strict audit reports web and UI findings on fresh inputs', (t) => {
  const { write, run, readReport } = createProject(t);
  write('src/page.tsx', `const page = <p>{tI18nHardcoded('ok')}</p>;`);
  const clean = run();
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  write('src/page.tsx', String.raw`const page = <p>Save changes</p>;
const icon = <i className={t('ok')} />;
const missing = \u0074I18nHardcoded.raw('missing');`);
  write(`${ui}/style.ts`, String.raw`const style = { transform: \u0074('rotate') };`);
  write('translations/de.json', JSON.stringify({
    hardcodedUi: { ok: 'Hallo {name}' }, url: 'https://example.de',
  }));
  const failed = run();
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /Hardcoded UI text findings \(1\) exceed --max-hardcoded=0/);
  assert.match(failed.stdout, /src\/page.tsx:2: className <- ok/);
  assert.match(failed.stdout, /packages\/ui\/src\/style.ts:1: transform <- rotate/);
  assert.match(failed.stdout, /de: url \(url\)/);
  const report = readReport();
  assert.deepEqual(report.hardcoded, [
    { file: 'src/page.tsx', line: 1, kind: 'jsx-text', text: 'Save changes' },
  ]);
  assert.deepEqual(report.missingTranslationReferences, [
    { file: 'src/page.tsx', line: 3, key: 'missing' },
  ]);
  assert.deepEqual(report.translations.find(({ locale }) => locale === 'de').invalid, [
    'hardcodedUi.ok: ICU arguments or rich-text tags differ',
  ]);
});

test('a catalog exemption covers only its own file, root and text', (t) => {
  const { write, run, readReport } = createProject(t);
  write('src/features/accounts/settings/branding-tab.tsx', `
const SLOTS = { title: 'Exempt root', body: <p>{pick({ title: 'JSX in an exempt root' })}</p> };
const OTHER = { title: 'Other root' };`);
  write('src/features/marketing/how-it-work/step/step-computer.tsx', `
const TOOL_CALLS = [{ title: 'Run the billing suite' }, { title: 'bun test apps/api/src/billing' },
  { title: 'Other text' }], OTHER = { title: 'Run the billing suite' };`);
  write('src/features/sso-setup/guide-translation-keys.generated.ts', `const keys = { 'Known guide': 'text0a' };`);
  write('src/features/sso-setup/guides.ts', `const GUIDES = [{ title: 'Known guide', steps: ['Known guide'] }, { title: 'New' }];`);
  write('src/i18n/roles-translation-keys.generated.ts', `const keys = { Known: 'text0a', title: 'Generated' };`);
  write('src/features/marketing/solutions/roles/sales.ts', `const ROLE = { title: 'Known', summary: 'New', lines: ['some code'] };`);
  write('src/access/sharing-intent.ts', `const DEFAULT_COPY = { title: 'Web twin' }, SLOTS = { title: 'Root of another file' };`);
  write(`${ui}/access/sharing-intent.ts`, `const DEFAULT_COPY = { title: 'Exempt UI root' }, LOCAL = { title: 'Localized' }; localizeUiCatalog({ LOCAL });`);
  assert.equal(run().status, 1);
  // Bun lists a directory unsorted: order by file, keep the audit's order within a file.
  const findings = readReport().hardcoded.sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(findings.map((f) => `${f.file}:${f.line} ${f.kind} ${f.text}`), [
    'src/access/sharing-intent.ts:1 display-property:title Web twin',
    'src/access/sharing-intent.ts:1 display-property:title Root of another file',
    'src/features/accounts/settings/branding-tab.tsx:2 jsx-expression JSX in an exempt root',
    'src/features/accounts/settings/branding-tab.tsx:3 display-property:title Other root',
    'src/features/marketing/how-it-work/step/step-computer.tsx:3 display-property:title Other text',
    'src/features/marketing/how-it-work/step/step-computer.tsx:3 display-property:title Run the billing suite',
    'src/features/marketing/solutions/roles/sales.ts:1 display-property:summary New',
    'src/features/sso-setup/guides.ts:1 display-property:title New',
  ]);
});
