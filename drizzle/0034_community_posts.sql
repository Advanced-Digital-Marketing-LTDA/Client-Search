CREATE TABLE "community_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"community_id" uuid NOT NULL,
	"url" text NOT NULL,
	"url_hash" text NOT NULL,
	"title" text,
	"summary" text NOT NULL,
	"published_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_posts_community_url_unique" UNIQUE("community_id","url_hash"),
	CONSTRAINT "community_posts_workspace_id_unique" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "actions" ALTER COLUMN "find_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "actions" ADD COLUMN "post_id" uuid;--> statement-breakpoint
ALTER TABLE "communities" ADD COLUMN "topic" text;--> statement-breakpoint
ALTER TABLE "communities" ADD COLUMN "refreshing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "communities" ADD COLUMN "refreshed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "stealth_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "communities" ADD CONSTRAINT "communities_workspace_id_unique" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "community_posts" ADD CONSTRAINT "community_posts_community_fk" FOREIGN KEY ("workspace_id","community_id") REFERENCES "public"."communities"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "community_posts_created_at_idx" ON "community_posts" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_workspace_post_fk" FOREIGN KEY ("workspace_id","post_id") REFERENCES "public"."community_posts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_workspace_post_unique" UNIQUE("workspace_id","post_id");--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_find_or_post" CHECK (num_nonnulls("actions"."find_id", "actions"."post_id") = 1);