-- Migration: session_search_metadata
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: <why old code tolerates this change, or why it cannot still be running>
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

ALTER TABLE "kortix"."project_sessions" ADD COLUMN "search_metadata" jsonb;
-- mixed-version-safe: nullable projection; old writers are covered by the trigger,
-- new readers fall back for rows not yet backfilled. No existing field changes.
create function kortix.session_search_metadata(value jsonb) returns jsonb
language sql immutable parallel safe
as $$
  select coalesce((
    select jsonb_strip_nulls(jsonb_build_object(
      'custom_name', m.custom_name, 'name', m.name,
      'first_prompt', m.first_prompt, 'source', m.source,
      'runtime_sessions', (
        select jsonb_agg(jsonb_build_object('title', entry->>'title'))
        from jsonb_array_elements(case when jsonb_typeof(m.runtime_sessions) = 'array'
          then m.runtime_sessions else '[]'::jsonb end) as entries(entry)
        where entry->>'title' is not null
      )
    ))
    from jsonb_to_record(jsonb_path_query_first(value, 'strict $ ? (@.type() == "object")'))
      as m(custom_name text, name text, first_prompt text, source text, runtime_sessions jsonb)
  ), '{}'::jsonb)
$$;

create function kortix.project_sessions_search_metadata() returns trigger
language plpgsql as $$
begin
  new.search_metadata := kortix.session_search_metadata(new.metadata);
  return new;
end
$$;

create trigger project_sessions_search_metadata
before insert or update of metadata, search_metadata on kortix.project_sessions
for each row execute function kortix.project_sessions_search_metadata();
