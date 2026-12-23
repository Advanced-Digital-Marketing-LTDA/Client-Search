CREATE TYPE "public"."action_type" AS ENUM('comment', 'bid', 'reply', 'message', 'post');--> statement-breakpoint
CREATE TABLE "actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"client_id" uuid,
	"type" "action_type" NOT NULL,
	"done_at" timestamp with time zone NOT NULL,
	"day" date,
	"own_url" text,
	CONSTRAINT "actions_workspace_find_unique" UNIQUE("workspace_id","find_id")
);
--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "actions_workspace_find_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."workspace_finds"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "actions_client_day_idx" ON "actions" USING btree ("client_id","day");