import { expect, test } from 'bun:test';
import { up } from '../migrations/20261228013356797_session_search_metadata_backfill.concurrent';

// Run the actual migration against an isolated, minimal PostgreSQL fixture.
// A BEFORE STATEMENT trigger records the budget seen by each UPDATE batch.
// Must point at an empty disposable database, not the migrated shared template.
const url = process.env.SESSION_SEARCH_BACKFILL_TEST_DATABASE_URL;

test.skipIf(!url)('session backfill keeps short batches and gives vacuum its own budget', async () => {
  const { default: pg } = await import('pg');
  const { MigrationBuilder } = await import('node-pg-migrate');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let created = false;
  try {
    await client.query('create schema kortix');
    created = true;
    await client.query(`create table kortix.project_sessions(session_id text primary key, search_metadata jsonb);
      create table public.batch_budgets(value text);
      create function public.record_batch_budget() returns trigger language plpgsql as $$
      begin
        insert into public.batch_budgets values (current_setting('statement_timeout'));
        return null;
      end $$;
      create trigger record_budget before update on kortix.project_sessions
        for each statement execute function public.record_batch_budget();
      insert into kortix.project_sessions select lpad(n::text, 4, '0'), null
        from generate_series(1, 201) n;`);
    const builder = new MigrationBuilder({
      query: client.query.bind(client),
      select: async (query, values?) => (await client.query(query, values)).rows,
    }, {}, false, { info: () => {}, warn: () => {}, error: () => {} });
    await up(builder);
    expect((await client.query('show statement_timeout')).rows[0].statement_timeout).toBe('30min');
    expect((await client.query('select distinct value from public.batch_budgets')).rows).toEqual([{ value: '30s' }]);
    expect((await client.query('select count(*)::int as n from kortix.project_sessions where search_metadata is null')).rows[0].n).toBe(0);
    await up(builder);
    expect((await client.query('show statement_timeout')).rows[0].statement_timeout).toBe('30min');
  } finally {
    if (created) await client.query('drop schema kortix cascade; drop table if exists public.batch_budgets; drop function if exists public.record_batch_budget()');
    await client.end();
  }
});
