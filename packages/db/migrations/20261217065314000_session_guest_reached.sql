-- Migration: session_guest_reached
--
-- Drive-style Access Plan AD88, PR #14665 (Strix review 11): when a guest of
-- the workspace first stood in a session's request chain (its creator, the
-- person a turn runs for, a person a share, a Space or a channel names). The
-- API sets it once and never clears it (apps/api/src/iam/authorize.ts
-- `guestChainOf`): a marked session, and every session it started, acts for a
-- guest, so it keeps the guest allow-list after the guest's reach ends. A
-- nullable column with no default: a catalog-only change, no table rewrite.
-- No backfill: no guest existed before the guest role (20261217065313000), so
-- no existing session has a guest in its chain.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."project_sessions" ADD COLUMN "guest_reached_at" timestamp with time zone;
