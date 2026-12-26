CREATE TYPE "public"."business_source" AS ENUM('google', 'instagram');--> statement-breakpoint
CREATE TYPE "public"."lead_status" AS ENUM('new', 'contacted', 'hidden');--> statement-breakpoint
CREATE TYPE "public"."map_outcome" AS ENUM('done', 'more', 'too-large', 'no-place', 'key-refused', 'failed', 'lost');--> statement-breakpoint
CREATE TYPE "public"."website_kind" AS ENUM('none', 'page', 'own');--> statement-breakpoint
ALTER TYPE "public"."provider" ADD VALUE 'googlemaps' BEFORE 'anthropic';--> statement-breakpoint
CREATE TABLE "businesses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" "business_source" NOT NULL,
	"source_id" text NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"address" text,
	"phone" text,
	"website" text,
	"website_kind" "website_kind" NOT NULL,
	"rating" double precision,
	"reviews" integer NOT NULL,
	"closed" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "businesses_source_id_unique" UNIQUE("source","source_id"),
	CONSTRAINT "businesses_reviews" CHECK ("businesses"."reviews" >= 0),
	CONSTRAINT "businesses_website" CHECK (("businesses"."website" is null) = ("businesses"."website_kind" = 'none'))
);
--> statement-breakpoint
CREATE TABLE "map_searches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source" "business_source" NOT NULL,
	"kind" text NOT NULL,
	"place" text NOT NULL,
	"most" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"run_id" uuid,
	"progressed_at" timestamp with time zone,
	"hold_id" uuid,
	"area" text,
	"calls" integer DEFAULT 0 NOT NULL,
	"taken" integer DEFAULT 0 NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"outcome" "map_outcome",
	"ran_at" timestamp with time zone,
	CONSTRAINT "map_searches_running" CHECK (("map_searches"."run_id" is null) = ("map_searches"."progressed_at" is null) and ("map_searches"."run_id" is not null or "map_searches"."hold_id" is null)),
	CONSTRAINT "map_searches_ran" CHECK (("map_searches"."outcome" is null) = ("map_searches"."ran_at" is null)),
	CONSTRAINT "map_searches_most" CHECK ("map_searches"."most" between 1 and 1000),
	CONSTRAINT "map_searches_not_negative" CHECK ("map_searches"."calls" >= 0 and "map_searches"."taken" >= 0 and "map_searches"."added" >= 0)
);
--> statement-breakpoint
CREATE TABLE "workspace_businesses" (
	"workspace_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"search_id" uuid,
	"status" "lead_status" DEFAULT 'new' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_businesses_workspace_id_business_id_pk" PRIMARY KEY("workspace_id","business_id")
);
--> statement-breakpoint
ALTER TABLE "map_searches" ADD CONSTRAINT "map_searches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_businesses" ADD CONSTRAINT "workspace_businesses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_businesses" ADD CONSTRAINT "workspace_businesses_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_businesses" ADD CONSTRAINT "workspace_businesses_search_id_map_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."map_searches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "businesses_fetched_at_idx" ON "businesses" USING btree ("fetched_at");--> statement-breakpoint
CREATE INDEX "map_searches_workspace_id_idx" ON "map_searches" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "map_searches_progressed_at_idx" ON "map_searches" USING btree ("progressed_at");--> statement-breakpoint
CREATE INDEX "workspace_businesses_business_id_idx" ON "workspace_businesses" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "workspace_businesses_search_id_idx" ON "workspace_businesses" USING btree ("search_id");