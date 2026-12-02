/**
 * Import workspaces' config from git into their config volumes, in a batch
 * (Config Volume Plan P3.2). The same import as the operator route
 * `POST /v1/admin/api/projects/:id/config-volume/import`, without its file
 * limit. Safe to re-run: a workspace already imported writes nothing.
 *
 * Run from `apps/api`, against ONE environment's database and Platinum:
 *
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts <project id> [<project id> …]
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts --file ids.txt
 *
 * `--file` reads one project id per line (blank lines and `#` comments are
 * skipped). Two projects import at a time. Prints one line per project (id,
 * files, bytes, version or the refusal) and the totals; exits 1 when any
 * project was refused or failed.
 */
import { readFile } from 'node:fs/promises';
import { loadConfigImport } from '../projects/surface';
import { mapWithConcurrency } from '../shared/map-with-concurrency';

const CONCURRENCY = 2;

async function projectIds(argv: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file') {
      const text = await readFile(argv[++i] ?? '', 'utf8');
      ids.push(...text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean));
    } else ids.push(argv[i]!);
  }
  return [...new Set(ids)];
}

async function main(): Promise<number> {
  const ids = await projectIds(process.argv.slice(2));
  if (!ids.length) {
    console.error('usage: bun run src/scripts/config-volume-import.ts <project id>… | --file <ids.txt>');
    return 2;
  }
  const m = await loadConfigImport();
  const totals = { imported: 0, already: 0, refused: 0, failed: 0, files: 0, bytes: 0, changed: 0 };
  await mapWithConcurrency(ids, CONCURRENCY, async (id) => {
    const start = performance.now();
    try {
      const r = await m.importWorkspaceConfigFromGit(id);
      totals[r.status === 'imported' ? 'imported' : 'already']++;
      totals.files += r.files;
      totals.bytes += r.bytes;
      totals.changed += r.changed_files;
      console.log(`${id}  ${r.status.padEnd(16)} files ${r.files}  bytes ${r.bytes}  changed ${r.changed_files}  version ${r.version_id}  git ${r.git_sha}  ${Math.round(performance.now() - start)} ms`);
    } catch (err) {
      const refused = err instanceof m.ConfigImportRefusedError || err instanceof m.ConfigRemovesUnsupportedError;
      totals[refused ? 'refused' : 'failed']++;
      const code = err instanceof m.ConfigImportRefusedError ? err.code : err instanceof m.ConfigRemovesUnsupportedError ? 'config_import_removes_unsupported' : 'error';
      console.log(`${id}  ${(refused ? 'refused' : 'failed').padEnd(16)} ${code}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  console.log(
    `total ${ids.length}: imported ${totals.imported}, already imported ${totals.already}, refused ${totals.refused}, failed ${totals.failed}; files ${totals.files}, bytes ${totals.bytes}, changed files ${totals.changed}`,
  );
  return totals.failed || totals.refused ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
