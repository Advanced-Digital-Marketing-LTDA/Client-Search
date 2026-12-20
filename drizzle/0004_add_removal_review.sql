CREATE TYPE "public"."removal_status" AS ENUM('pending', 'confirmed');--> statement-breakpoint
ALTER TABLE "removals" ADD COLUMN "status" "removal_status";--> statement-breakpoint
ALTER TABLE "removals" ADD COLUMN "target" text;--> statement-breakpoint
ALTER TABLE "removals" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "removals" ADD COLUMN "decided_by" uuid;--> statement-breakpoint
ALTER TABLE "removals" ADD CONSTRAINT "removals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "removals_status_created_at_idx" ON "removals" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE "removals" ADD CONSTRAINT "removals_target_only_while_pending" CHECK (("removals"."status" = 'pending') = ("removals"."target" is not null));