CREATE TYPE "public"."look_outcome" AS ENUM('done', 'crowded', 'more', 'too-large', 'no-place', 'key-refused', 'failed', 'lost', 'no-credits');--> statement-breakpoint
CREATE TABLE "map_sightings" (
	"search_id" uuid NOT NULL,
	"source_id" text NOT NULL,
	CONSTRAINT "map_sightings_search_id_source_id_pk" PRIMARY KEY("search_id","source_id")
);
--> statement-breakpoint
CREATE TABLE "map_watches" (
	"search_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"most" integer NOT NULL,
	"box" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"since" timestamp with time zone,
	"next_look_at" timestamp with time zone,
	"look_id" uuid,
	"progressed_at" timestamp with time zone,
	"hold_id" uuid,
	"calls" integer DEFAULT 0 NOT NULL,
	"taken" integer DEFAULT 0 NOT NULL,
	"added" integer DEFAULT 0 NOT NULL,
	"outcome" "look_outcome",
	"looked_at" timestamp with time zone,
	CONSTRAINT "map_watches_looking" CHECK (("map_watches"."look_id" is null) = ("map_watches"."progressed_at" is null) and ("map_watches"."look_id" is not null or "map_watches"."hold_id" is null)),
	CONSTRAINT "map_watches_looked" CHECK (("map_watches"."outcome" is null) = ("map_watches"."looked_at" is null)),
	CONSTRAINT "map_watches_counts" CHECK ("map_watches"."most" > 0 and "map_watches"."calls" >= 0 and "map_watches"."taken" >= 0 and "map_watches"."added" >= 0)
);
--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "opening" boolean;--> statement-breakpoint
ALTER TABLE "workspace_businesses" ADD COLUMN "listed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "map_sightings" ADD CONSTRAINT "map_sightings_search_id_map_watches_search_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."map_watches"("search_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_watches" ADD CONSTRAINT "map_watches_search_id_map_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."map_searches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_watches" ADD CONSTRAINT "map_watches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "map_watches_workspace_id_idx" ON "map_watches" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "map_watches_next_look_at_idx" ON "map_watches" USING btree ("next_look_at");--> statement-breakpoint
CREATE INDEX "map_watches_progressed_at_idx" ON "map_watches" USING btree ("progressed_at");