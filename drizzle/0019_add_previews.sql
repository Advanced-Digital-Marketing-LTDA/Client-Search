ALTER TABLE "searches" ADD COLUMN "examples" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "previewed_at" timestamp with time zone;