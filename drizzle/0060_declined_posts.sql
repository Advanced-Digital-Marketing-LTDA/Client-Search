CREATE TABLE "declined_posts" (
	"workspace_id" uuid NOT NULL,
	"url_hash" text NOT NULL,
	"declined_at" timestamp with time zone NOT NULL,
	CONSTRAINT "declined_posts_workspace_id_url_hash_pk" PRIMARY KEY("workspace_id","url_hash"),
	CONSTRAINT "declined_posts_url_hash_is_sha256" CHECK ("declined_posts"."url_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "declined_posts" ADD CONSTRAINT "declined_posts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "declined_posts_declined_at_idx" ON "declined_posts" USING btree ("declined_at");