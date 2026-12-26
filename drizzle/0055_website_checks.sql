CREATE TYPE "public"."check_outcome" AS ENUM('done', 'key-refused', 'failed', 'lost');--> statement-breakpoint
CREATE TYPE "public"."website_state" AS ENUM('scored', 'lost', 'blocked', 'elsewhere', 'unreached', 'down');--> statement-breakpoint
ALTER TYPE "public"."business_source" ADD VALUE 'typed';--> statement-breakpoint
CREATE TABLE "website_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"hold_id" uuid,
	"total" integer NOT NULL,
	"remaining" text[] NOT NULL,
	"taken" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"progressed_at" timestamp with time zone NOT NULL,
	"outcome" "check_outcome",
	CONSTRAINT "website_checks_ended" CHECK ("website_checks"."outcome" is null or "website_checks"."hold_id" is null),
	CONSTRAINT "website_checks_counts" CHECK ("website_checks"."total" > 0 and "website_checks"."taken" >= 0 and cardinality("website_checks"."remaining") <= "website_checks"."total")
);
--> statement-breakpoint
CREATE TABLE "websites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"homepage" text NOT NULL,
	"state" "website_state" NOT NULL,
	"score" integer,
	"reasons" text[] NOT NULL,
	"desktop" "bytea",
	"phone" "bytea",
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "websites_homepage_unique" UNIQUE("homepage"),
	CONSTRAINT "websites_score" CHECK (("websites"."score" is null) = ("websites"."state" <> 'scored') and "websites"."score" between 0 and 100),
	CONSTRAINT "websites_pictures" CHECK (("websites"."desktop" is null) = ("websites"."phone" is null) and ("websites"."desktop" is null) = ("websites"."state" in ('elsewhere', 'unreached', 'down')))
);
--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "homepage" text GENERATED ALWAYS AS (case when website_kind = 'own' and length(website) <= 2000 then split_part(split_part(website, '#', 1), '?', 1) end) STORED;--> statement-breakpoint
ALTER TABLE "website_checks" ADD CONSTRAINT "website_checks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "website_checks_workspace_id_idx" ON "website_checks" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "website_checks_running_unique" ON "website_checks" USING btree ("workspace_id") WHERE "website_checks"."outcome" is null;--> statement-breakpoint
CREATE INDEX "websites_checked_at_idx" ON "websites" USING btree ("checked_at");--> statement-breakpoint
CREATE INDEX "businesses_homepage_idx" ON "businesses" USING btree ("homepage");