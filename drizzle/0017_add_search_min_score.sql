ALTER TABLE "searches" ADD COLUMN "min_score" integer DEFAULT 70;--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_min_score" CHECK ("searches"."min_score" between 0 and 100);