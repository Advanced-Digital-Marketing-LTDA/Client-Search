CREATE TYPE "public"."opening_hire" AS ENUM('freelancer', 'contractor', 'agency');--> statement-breakpoint
ALTER TYPE "public"."business_source" ADD VALUE 'jobs';--> statement-breakpoint
CREATE TABLE "openings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"search_id" uuid,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"company" text NOT NULL,
	"location" text,
	"url" text NOT NULL,
	"board" text,
	"hires" "opening_hire"[] NOT NULL,
	"business" text,
	"pay" text,
	"summary" text NOT NULL,
	"posted_at" timestamp with time zone,
	"status" "lead_status" DEFAULT 'new' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "openings_workspace_key_unique" UNIQUE("workspace_id","key"),
	CONSTRAINT "openings_hires" CHECK (cardinality("openings"."hires") > 0)
);
--> statement-breakpoint
ALTER TABLE "map_searches" DROP CONSTRAINT "map_searches_instagram";--> statement-breakpoint
ALTER TABLE "map_searches" ADD COLUMN "business_types" text[];--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "openings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "openings" ADD CONSTRAINT "openings_search_id_map_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."map_searches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "openings_search_id_idx" ON "openings" USING btree ("search_id");--> statement-breakpoint
CREATE INDEX "openings_seen_at_idx" ON "openings" USING btree ("seen_at");--> statement-breakpoint
ALTER TABLE "map_searches" ADD CONSTRAINT "map_searches_words" CHECK (("map_searches"."source" = 'google') = ("map_searches"."words" is null) and ("map_searches"."source" = 'google') = ("map_searches"."country" is null));--> statement-breakpoint
ALTER TABLE "map_searches" ADD CONSTRAINT "map_searches_business_types" CHECK (("map_searches"."source" in ('google', 'instagram')) = ("map_searches"."business_types" is null));