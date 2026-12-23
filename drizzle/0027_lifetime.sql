ALTER TYPE "public"."checkout_outcome" ADD VALUE 'refunded';--> statement-breakpoint
CREATE TABLE "lifetime_places" (
	"number" integer PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lifetime_places_workspace_id_unique" UNIQUE("workspace_id"),
	CONSTRAINT "lifetime_places_number" CHECK ("lifetime_places"."number" between 1 and 1000)
);
--> statement-breakpoint
ALTER TABLE "search_queries" ADD COLUMN "resumes" boolean;--> statement-breakpoint
ALTER TABLE "lifetime_places" ADD CONSTRAINT "lifetime_places_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;