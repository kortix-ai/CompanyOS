// batched-dml: keyset scans at most 100 sessions per independently committed statement.
// Nullable fallback keeps old rows searchable during this resumable pass.
export const shorthands = undefined;

/** @param {import('node-pg-migrate').MigrationBuilder} pgm */
export const up = async (pgm) => {
  pgm.noTransaction();
  await pgm.db.query(`set lock_timeout = '5s'`);
  await pgm.db.query(`set statement_timeout = '30s'`);
  let after: string | null = null;
  for (;;) {
    const { rows } = await pgm.db.query(`
      with batch as materialized (
        select session_id from kortix.project_sessions
        where ($1::text is null or session_id > $1) and search_metadata is null
        order by session_id limit 100
      ), updated as (
        update kortix.project_sessions s set search_metadata = '{}'::jsonb
        from batch b where s.session_id = b.session_id and s.search_metadata is null
        returning s.session_id
      )
      select (select max(session_id) from batch) as last,
             (select count(*) from updated) as updated
    `, [after]);
    if (rows[0]?.last == null) break;
    after = rows[0].last;
  }
  // Whole-table maintenance can outlast an individual 100-row batch.
  await pgm.db.query(`set statement_timeout = '30min'`);
  await pgm.db.query('vacuum (analyze) kortix.project_sessions');
};
export const down = false;
