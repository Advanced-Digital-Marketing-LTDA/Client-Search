CREATE TYPE "public"."find_status" AS ENUM('new', 'opened', 'contacted', 'won', 'lost', 'hidden');--> statement-breakpoint
CREATE TABLE "finds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"url" text NOT NULL,
	"url_hash" text NOT NULL,
	"site" text NOT NULL,
	"title" text NOT NULL,
	"snippet" text NOT NULL,
	"published_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finds_url_hash_unique" UNIQUE("url_hash"),
	CONSTRAINT "finds_url_hash_is_sha256" CHECK ("finds"."url_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "workspace_finds" (
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"status" "find_status" DEFAULT 'new' NOT NULL,
	"notes" text,
	"value_won_cents" integer,
	"saved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_finds_workspace_id_find_id_pk" PRIMARY KEY("workspace_id","find_id"),
	CONSTRAINT "workspace_finds_value_won_not_negative" CHECK ("workspace_finds"."value_won_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_finds" ADD CONSTRAINT "workspace_finds_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_finds" ADD CONSTRAINT "workspace_finds_find_id_finds_id_fk" FOREIGN KEY ("find_id") REFERENCES "public"."finds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finds_first_seen_at_idx" ON "finds" USING btree ("first_seen_at");--> statement-breakpoint
CREATE INDEX "workspace_finds_find_id_idx" ON "workspace_finds" USING btree ("find_id");--> statement-breakpoint
CREATE INDEX "workspace_finds_saved_idx" ON "workspace_finds" USING btree ("workspace_id","saved_at") WHERE "workspace_finds"."saved_at" is not null;