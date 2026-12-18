-- Migration: review_inbox_v2
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- All constraints and indexes target new tables. The existing profile field is nullable.

CREATE TABLE "kortix"."review_artifacts" (
	"item_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ordinal" integer NOT NULL,
	"part" jsonb NOT NULL,
	CONSTRAINT "review_artifacts_item_id_revision_ordinal_pk" PRIMARY KEY("item_id","revision","ordinal"),
	CONSTRAINT "review_artifact_ordinal" CHECK ("kortix"."review_artifacts"."ordinal" >= 0)
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_artifacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."review_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"item_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"actor_id" uuid,
	"actor_agent" text,
	"event_type" text NOT NULL,
	"body" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivery_id" text,
	CONSTRAINT "review_event_receipt" UNIQUE("item_id","revision","id")
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."review_idempotency" (
	"project_id" uuid NOT NULL,
	"principal" text NOT NULL,
	"key" text NOT NULL,
	"hash" text NOT NULL,
	"item_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"event_id" uuid NOT NULL,
	CONSTRAINT "review_idempotency_project_id_principal_key_pk" PRIMARY KEY("project_id","principal","key")
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_idempotency" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."review_inbox_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_key" text NOT NULL,
	"subject_key" text NOT NULL,
	"origin_agent" text NOT NULL,
	"origin_session_id" text,
	"requester_id" uuid,
	"reviewer_id" uuid,
	"reviewer_agent" text,
	"require_human" boolean DEFAULT true NOT NULL,
	"phase" text NOT NULL,
	"outcome" text,
	"risk" text DEFAULT 'medium' NOT NULL,
	"ask" text NOT NULL,
	"main_visual" jsonb NOT NULL,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "review_inbox_source" UNIQUE("project_id","kind","source_key"),
	CONSTRAINT "review_inbox_project_item" UNIQUE("project_id","id"),
	CONSTRAINT "review_inbox_kind" CHECK ("kortix"."review_inbox_items"."kind" IN ('output','change_request','connector','tool','question','permission')),
	CONSTRAINT "review_inbox_phase" CHECK ("kortix"."review_inbox_items"."phase" IN ('human_review','agent_review','changes_requested','done','dismissed','expired')),
	CONSTRAINT "review_inbox_risk" CHECK ("kortix"."review_inbox_items"."risk" IN ('none','low','medium','high')),
	CONSTRAINT "review_inbox_revision" CHECK ("kortix"."review_inbox_items"."current_revision" > 0),
	CONSTRAINT "review_inbox_ask" CHECK (btrim("kortix"."review_inbox_items"."ask") <> '' AND "kortix"."review_inbox_items"."ask" !~ '[[:cntrl:]]'),
	CONSTRAINT "review_inbox_visual" CHECK (coalesce("kortix"."review_inbox_items"."main_visual"->>'type','') IN ('image','video','capture'))
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_inbox_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."review_revisions" (
	"item_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"ask" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "review_revisions_item_id_revision_pk" PRIMARY KEY("item_id","revision"),
	CONSTRAINT "review_revision_positive" CHECK ("kortix"."review_revisions"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "kortix"."review_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_profiles" ADD COLUMN IF NOT EXISTS "review_policy" jsonb;--> statement-breakpoint
ALTER TABLE "kortix"."review_artifacts" ADD CONSTRAINT "review_artifacts_revision_fk" FOREIGN KEY ("item_id","revision") REFERENCES "kortix"."review_revisions"("item_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_events" ADD CONSTRAINT "review_events_revision_fk" FOREIGN KEY ("item_id","revision") REFERENCES "kortix"."review_revisions"("item_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_idempotency" ADD CONSTRAINT "review_request_item_fk" FOREIGN KEY ("project_id","item_id") REFERENCES "kortix"."review_inbox_items"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_idempotency" ADD CONSTRAINT "review_request_receipt_fk" FOREIGN KEY ("item_id","revision","event_id") REFERENCES "kortix"."review_events"("item_id","revision","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_inbox_items" ADD CONSTRAINT "review_inbox_items_project_id_projects_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "kortix"."projects"("project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_inbox_items" ADD CONSTRAINT "review_inbox_items_account_id_accounts_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "kortix"."accounts"("account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."review_revisions" ADD CONSTRAINT "review_revisions_item_id_review_inbox_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "kortix"."review_inbox_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_events_timeline" ON "kortix"."review_events" USING btree ("item_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "review_request_event" ON "kortix"."review_idempotency" USING btree ("item_id","revision","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "review_inbox_open_subject" ON "kortix"."review_inbox_items" USING btree ("project_id","origin_agent","subject_key") WHERE "kortix"."review_inbox_items"."kind" = 'output' AND "kortix"."review_inbox_items"."phase" IN ('human_review','agent_review','changes_requested');--> statement-breakpoint
CREATE INDEX "review_inbox_project_page" ON "kortix"."review_inbox_items" USING btree ("project_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "review_inbox_account_page" ON "kortix"."review_inbox_items" USING btree ("account_id","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "review_inbox_reviewer_page" ON "kortix"."review_inbox_items" USING btree ("reviewer_id","phase","updated_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "review_inbox_origin_session" ON "kortix"."review_inbox_items" USING btree ("project_id","origin_session_id");--> statement-breakpoint
CREATE INDEX "review_inbox_pending_agent" ON "kortix"."review_inbox_items" USING btree ("updated_at","id") WHERE "kortix"."review_inbox_items"."phase" = 'agent_review';--> statement-breakpoint
CREATE INDEX "review_inbox_expiry" ON "kortix"."review_inbox_items" USING btree ("expires_at") WHERE "kortix"."review_inbox_items"."expires_at" IS NOT NULL AND "kortix"."review_inbox_items"."phase" IN ('human_review','agent_review','changes_requested');
