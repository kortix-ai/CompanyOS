/**
 * Import workspaces' config from git into their config volumes, in a batch
 * (Config Volume Plan P3.2). The same import as the operator route
 * `POST /v1/admin/api/projects/:id/config-volume/import`, without its bound
 * of 500 files and 25 MB. Safe to re-run: a workspace already imported writes
 * nothing.
 *
 * Run from `apps/api`, against ONE environment's database and Platinum:
 *
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts [options] <project id>…
 *   dotenvx run -f .env.<env> -- bun run src/scripts/config-volume-import.ts [options] --file ids.txt
 *
 * Options:
 *   --file <path>         one project id per line (blank lines and `#` comments are skipped)
 *   --dry-run             classify and size the config at the tip, and answer what the import
 *                         would (`would_import` or the refusal code). No volume, no Platinum call,
 *                         no write. The census: totals per code and per class.
 *   --out <path>          append one JSON line per workspace: id, state, code, git sha, version id,
 *                         counts per class, bytes, duration, and the paths of a refusal. A re-run
 *                         with the same file skips the workspaces it records as done
 *                         (`imported` / `already_imported`; in a dry run, `would_import`).
 *   --max-failures <n>    stop starting workspaces once n were refused or failed
 *   --concurrency <n>     workspaces in flight (default 2)
 *
 * Standard output: one line per workspace with only its id, state, code and
 * counts (no repository URL, no file path, no error text), then the totals
 * per state, per code and per class. Log lines go to standard error
 * (`LOG_LEVEL` defaults to `warn` here). Exit code 0: every workspace done;
 * 1: any refusal or failure; 2: usage.
 */
import { appendFile, readFile } from 'node:fs/promises';

const USAGE =
  'usage: bun run src/scripts/config-volume-import.ts [--dry-run] [--out <file.jsonl>] [--max-failures <n>] [--concurrency <n>] (<project id>… | --file <ids.txt>)';

type State = 'imported' | 'already_imported' | 'would_import' | 'refused' | 'failed' | 'skipped';

interface Args {
  ids: string[];
  dryRun: boolean;
  out: string | null;
  maxFailures: number;
  concurrency: number;
}

/** The arguments, or null for a usage error. */
async function parseArgs(argv: string[]): Promise<Args | null> {
  const args: Args = { ids: [], dryRun: false, out: null, maxFailures: Infinity, concurrency: 2 };
  const count = (value: string | undefined) => (value && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : null);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--out') {
      args.out = argv[++i] ?? null;
      if (!args.out) return null;
    } else if (arg === '--max-failures' || arg === '--concurrency') {
      const n = count(argv[++i]);
      if (n === null) return null;
      if (arg === '--max-failures') args.maxFailures = n;
      else args.concurrency = n;
    } else if (arg === '--file') {
      const path = argv[++i];
      if (!path) return null;
      const text = await readFile(path, 'utf8');
      args.ids.push(...text.split('\n').map((line) => line.replace(/#.*/, '').trim()).filter(Boolean));
    } else if (arg.startsWith('--')) return null;
    else args.ids.push(arg);
  }
  args.ids = [...new Set(args.ids)];
  return args.ids.length ? args : null;
}

/** The ids the result file records as done for this mode. */
async function doneIds(out: string | null, dryRun: boolean): Promise<Set<string>> {
  const done = new Set<string>();
  if (!out) return done;
  let text = '';
  try {
    text = await readFile(out, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return done;
    throw err;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line) as { project_id?: string; state?: State; dry_run?: boolean };
    const finished = dryRun ? record.dry_run === true && record.state === 'would_import' : record.dry_run !== true && (record.state === 'imported' || record.state === 'already_imported');
    if (record.project_id && finished) done.add(record.project_id);
  }
  return done;
}

async function main(): Promise<number> {
  const args = await parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  // Before the API modules load: their info log lines would share standard output.
  process.env.LOG_LEVEL ??= 'warn';
  const { loadConfigImport } = await import('../projects/surface');
  const { mapWithConcurrency } = await import('../shared/map-with-concurrency');
  const m = await loadConfigImport();
  const done = await doneIds(args.out, args.dryRun);

  const states = new Map<State, number>();
  const codes = new Map<string, number>();
  const classes = { manifest: 0, convention: 0, reference: 0, closure: 0 };
  let failures = 0;
  const bump = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  await mapWithConcurrency(args.ids, args.concurrency, async (id) => {
    if (done.has(id) || failures >= args.maxFailures) {
      bump(states as Map<string, number>, 'skipped');
      console.log(`${id}  skipped`);
      return;
    }
    const start = performance.now();
    let record: Record<string, unknown>;
    try {
      const r = await m.importWorkspaceConfigFromGit(id, { dryRun: args.dryRun, actor: { via: 'script', userId: null } });
      for (const key of Object.keys(classes) as Array<keyof typeof classes>) classes[key] += r.classes[key];
      record = {
        state: r.status,
        code: null,
        git_sha: r.git_sha,
        version_id: r.version_id,
        files: r.files,
        bytes: r.bytes,
        changed_files: r.changed_files,
        classes: r.classes,
        links: r.links,
        executables: r.executables,
      };
    } catch (err) {
      failures++;
      if (err instanceof m.ConfigImportRefusedError) {
        record = { state: 'refused', code: err.code, git_sha: err.detail.git_sha ?? null, last_good_commit: err.detail.last_good_commit ?? null, paths: err.detail.paths ?? [], limit_bytes: err.detail.limit_bytes ?? null };
      } else if (err instanceof m.ConfigImportVerifyError) {
        record = { state: 'failed', code: 'config_import_verify_failed', version_id: err.versionId, paths: err.paths.slice(0, 200) };
      } else if (err instanceof m.ConfigFileTooLargeError) {
        record = { state: 'refused', code: 'config_import_file_too_large', paths: err.paths, limit_bytes: err.limitBytes };
      } else if (err instanceof m.DriveStorageError) {
        record = { state: 'failed', code: err.code ?? `platinum_${err.status}` };
      } else {
        record = { state: 'failed', code: err instanceof Error ? err.name : 'error' };
      }
    }
    const state = record.state as State;
    const duration_ms = Math.round(performance.now() - start);
    bump(states as Map<string, number>, state);
    if (record.code) bump(codes, String(record.code));
    const counts = record.files === undefined ? '' : `  files ${record.files}  bytes ${record.bytes}  changed ${record.changed_files}  ${Object.entries(record.classes as object).map(([k, v]) => `${k} ${v}`).join('  ')}`;
    console.log(`${id}  ${state}${record.code ? `  ${record.code}` : ''}${counts}  ${duration_ms} ms`);
    if (args.out) await appendFile(args.out, `${JSON.stringify({ project_id: id, dry_run: args.dryRun, ...record, duration_ms, at: new Date().toISOString() })}\n`);
  });

  const line = (map: Map<string, number>) => [...map.entries()].sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  console.log(`total ${args.ids.length}${args.dryRun ? ' (dry run)' : ''}: ${line(states as Map<string, number>)}`);
  console.log(`codes: ${line(codes)}`);
  console.log(`classes: ${Object.entries(classes).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (!args.dryRun) {
    const { shutdownAuditEvents } = await import('../shared/audit');
    await shutdownAuditEvents();
  }
  return failures ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
