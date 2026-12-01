-- Migration: bot_blocked_connectors
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Bots (flag `kortix_bot`): the connectors a Bot's sessions may not use.
-- Additive only: a new column with a constant default is a catalog change on
-- PG 11+ (no table rewrite, no scan), and `bots` is new and small. Code from
-- before this migration never reads the column.

ALTER TABLE "kortix"."bots" ADD COLUMN "blocked_connectors" jsonb DEFAULT '[]'::jsonb NOT NULL;
