CREATE TYPE "public"."find_type" AS ENUM('request', 'job', 'gig', 'discussion', 'seller');--> statement-breakpoint
CREATE TABLE "find_ratings" (
	"search_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"relevant" boolean NOT NULL,
	"rated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "find_ratings_search_id_find_id_pk" PRIMARY KEY("search_id","find_id")
);
--> statement-breakpoint
CREATE TABLE "find_scores" (
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"type" "find_type" NOT NULL,
	"intent" integer NOT NULL,
	"summary" text NOT NULL,
	"location" text,
	"budget" text,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "find_scores_workspace_id_find_id_pk" PRIMARY KEY("workspace_id","find_id"),
	CONSTRAINT "find_scores_intent_in_range" CHECK ("find_scores"."intent" between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "offer" text;--> statement-breakpoint
ALTER TABLE "find_ratings" ADD CONSTRAINT "find_ratings_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "find_ratings" ADD CONSTRAINT "find_ratings_find_score_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."find_scores"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "find_scores" ADD CONSTRAINT "find_scores_workspace_find_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."workspace_finds"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "find_ratings_workspace_find_idx" ON "find_ratings" USING btree ("workspace_id","find_id");