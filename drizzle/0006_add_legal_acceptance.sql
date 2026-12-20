ALTER TABLE "users" ADD COLUMN "legal_version" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "legal_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_legal_acceptance_is_complete" CHECK (("users"."legal_version" is null) = ("users"."legal_accepted_at" is null));