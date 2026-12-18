/**
 * Reconcile one workspace after turning on review_v2. A dry run only reports
 * counts. Add --apply after reviewing them. The trigger's projection function
 * locks and checks the current source in each bounded batch. It never replays
 * a decision, calls an agent, or changes the source. Safe to restart.
 *
 * DATABASE_URL=... bun packages/db/scripts/review-inbox-backfill.ts --project <uuid> [--apply]
 */
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { withClient } from '../src/with-client';

const sources = [
  ['change_request', 'change_requests', 'cr_id', "s.status = 'open'"],
  ['connector', 'connector_calls', 'execution_id', "s.status = 'pending_approval'"],
  ['question', 'session_pending_questions', 'id', 's.answered_at is null'],
  ['permission', 'session_pending_permissions', 'id', 's.decided_at is null'],
] as const;

export async function reconcileReviewInbox(client: pg.Client, project: string, apply: boolean) {
  const workspace = await client.query(
    "select metadata #> '{experimental,review_v2}' = 'true'::jsonb as enabled from kortix.projects where project_id = $1",
    [project],
  );
  if (!workspace.rowCount) throw Error('Workspace not found');
  if (apply && !workspace.rows[0].enabled) throw Error('Enable review_v2 in the selected workspace before applying');
  const report = [];
  for (const [kind, table, id, open] of sources) {
    // Only static identifiers above enter the SQL. Include decisions made
    // while disabled, even if they are no longer open on the source.
    const relation = `from kortix.${table} s
      left join kortix.review_inbox_items r on r.project_id = s.project_id and r.kind = $2 and r.source_key = s.${id}::text
      where s.project_id = $1 and ((${open}) or r.phase in ('human_review','changes_requested'))`;
    const {
      rows: [counts],
    } = await client.query(
      `select count(*)::int as candidates,
      count(*) filter (where r.id is null)::int as missing,
      count(*) filter (where not (${open}))::int as closed_at_source ${relation}`,
      [project, kind],
    );
    let changed = 0;
    if (apply) {
      let after: string | null = null;
      for (;;) {
        // One statement per transaction. The row lock covers the read and the
        // projection, so no stale import can overwrite a live write.
        const { rows: batch }: pg.QueryResult<{ id: string; changed: boolean }> = await client.query(
          `
          with page as materialized (
            select s.${id} as id ${relation} and ($3::uuid is null or s.${id} > $3::uuid)
            order by s.${id} limit 100 for update of s
          )
          select id, kortix.project_review_source($2, id, $1) as changed from page order by id`,
          [project, kind, after],
        );
        changed += batch.filter((row) => row.changed).length;
        if (batch.length < 100) break;
        after = batch[batch.length - 1]!.id;
      }
    }
    report.push({ kind, ...counts, changed });
  }
  return report;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { project: { type: 'string' }, apply: { type: 'boolean' } } });
  const url = process.env.DATABASE_URL;
  const project = values.project;
  if (!url || !project) throw Error('Set DATABASE_URL and pass --project <uuid>');
  const apply = values.apply === true;
  const report = await withClient(url, async (client) => {
    await client.query("set lock_timeout = '2s'");
    await client.query("set statement_timeout = '30s'");
    return reconcileReviewInbox(client, project, apply);
  });
  console.log(JSON.stringify({ dry_run: !apply, report }));
}
