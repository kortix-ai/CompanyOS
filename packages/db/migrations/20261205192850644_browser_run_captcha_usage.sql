-- Migration: browser_run_captcha_usage
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- Two nullable columns on kortix.browser_account_runs: the CAPTCHA solves
-- Kortix charged for a browser and their cost in micro-USD, added to by the
-- charge tick (apps/api/src/billing/services/captcha-solve-charges.ts) and
-- summed for a Browser account's usage line. Nullable with no default: a
-- catalog-only change, no rewrite, no backfill. Old code never reads them.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."browser_account_runs" ADD COLUMN "captcha_solves" bigint;--> statement-breakpoint
ALTER TABLE "kortix"."browser_account_runs" ADD COLUMN "captcha_micros" bigint;
