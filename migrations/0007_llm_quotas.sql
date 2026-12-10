CREATE TABLE "llm_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"run_id" uuid,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"reserved_tokens" integer NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"error_code" text,
	"day_start" timestamp with time zone NOT NULL,
	"visitor_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "llm_calls_status" CHECK ("llm_calls"."status" IN ('reserved', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "llm_quota_windows" (
	"scope" text NOT NULL,
	"scope_key" text NOT NULL,
	"window_kind" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "llm_quota_windows_scope_scope_key_window_kind_window_start_pk" PRIMARY KEY("scope","scope_key","window_kind","window_start"),
	CONSTRAINT "llm_quota_windows_scope" CHECK ("llm_quota_windows"."scope" IN ('app', 'workspace', 'visitor')),
	CONSTRAINT "llm_quota_windows_kind" CHECK ("llm_quota_windows"."window_kind" IN ('minute', 'day')),
	CONSTRAINT "llm_quota_windows_nonneg" CHECK ("llm_quota_windows"."requests" >= 0 AND "llm_quota_windows"."tokens" >= 0)
);
--> statement-breakpoint
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Why: app_user must be able to reserve and settle quota rows; apply_app_grants() (0001/0006) grants on
-- all tables, so re-running it covers the two new tables without widening anything else.
-- The primary key on llm_quota_windows is what makes the conditional upsert in core/llm/quota.ts lock
-- one counter row per scope and window, so concurrent reservations can't overshoot a limit (T-QUO-01).
SELECT apply_app_grants();
