ALTER TABLE "searches" ADD COLUMN "not_empty_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "empty_runs" integer;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "slowed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_slowed" CHECK (("searches"."empty_runs" is null) = ("searches"."slowed_until" is null) and "searches"."empty_runs" >= 1);