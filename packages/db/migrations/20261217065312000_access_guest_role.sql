-- Migration: access_guest_role
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Drive-style Access Plan AD88 and AD90 (task B2), the schema half.
--
-- 1. `guest` joins kortix.account_role: the workspace role below member
--    (AD88). The compatibility view kortix.account_members casts the
--    account-scope role key to this enum, so the value must exist before any
--    `guest` assignment does. The role rows and their actions come in the
--    next migration (access_guest_role_seed). Nobody holds the role until a
--    person invites a guest after this deploy, so no reader meets the value
--    during the rollout.
-- enum-value-checked: account_role is used by kortix.account_members (the view casts the role key) and kortix.account_invitations.initial_role only; verified on the local copy with information_schema.columns (udt_name = 'account_role'). A faked baseline that skipped it breaks only its first guest (22P02 on that member's account_members row), never an existing read: no row holds 'guest' until a person invites a guest.
--
-- 2. kortix.app_agent_access_grants: the agents on an App's restricted
--    allow-list (AD90). A new, empty table: no backfill. Its own table keeps
--    kortix.secret_grant_principal at member and group, which the secret
--    allow-lists share (AD92: secrets do not change).
-- backfill-safe: no data is written; the table is new and empty.

ALTER TYPE "kortix"."account_role" ADD VALUE 'guest';--> statement-breakpoint
CREATE TABLE "kortix"."app_agent_access_grants" (
	"grant_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"service_account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."app_agent_access_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."app_agent_access_grants" ADD CONSTRAINT "app_agent_access_grants_app_id_apps_app_id_fk" FOREIGN KEY ("app_id") REFERENCES "kortix"."apps"("app_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."app_agent_access_grants" ADD CONSTRAINT "app_agent_access_grants_agent_fk" FOREIGN KEY ("service_account_id") REFERENCES "kortix"."service_accounts"("service_account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_agent_access_grants_unique" ON "kortix"."app_agent_access_grants" USING btree ("app_id","service_account_id");