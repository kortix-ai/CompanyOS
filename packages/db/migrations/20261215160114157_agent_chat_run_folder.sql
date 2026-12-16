-- Migration: agent_chat_run_folder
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
-- mixed-version-safe: expand only. Old code never names the new column: its inserts leave it null, which the check allows, and its selects list their own columns.
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- Session folders on the Agent chat (`kortix board folder`, BotRun.folder): the
-- name the agent filed a run's session in. A nullable column with no default:
-- metadata-only, no rewrite. The check is NOT VALID, so nothing is scanned
-- while ACCESS EXCLUSIVE is held; every existing row is null and passes, and
-- the validate migration that follows checks it.
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "folder" text;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD CONSTRAINT "agent_chat_runs_folder_check" CHECK ("kortix"."agent_chat_runs"."folder" is null or char_length("kortix"."agent_chat_runs"."folder") between 1 and 60) NOT VALID;