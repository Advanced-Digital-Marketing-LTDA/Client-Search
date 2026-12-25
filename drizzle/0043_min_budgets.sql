CREATE TYPE "public"."charge_kind" AS ENUM('job', 'monthly', 'free_build');--> statement-breakpoint
ALTER TABLE "searches" ALTER COLUMN "min_score" SET DEFAULT 40;--> statement-breakpoint
ALTER TABLE "find_scores" ADD COLUMN "budget_amount" double precision;--> statement-breakpoint
ALTER TABLE "find_scores" ADD COLUMN "budget_unit" text;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "charges" charge_kind DEFAULT 'job';--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "min_budgets" jsonb;--> statement-breakpoint
ALTER TABLE "find_scores" ADD CONSTRAINT "find_scores_priced" CHECK (("find_scores"."budget_amount" is null) = ("find_scores"."budget_unit" is null));--> statement-breakpoint
-- 70 was what every search started with, so one still on it takes the new start; any other score was picked and stays.
UPDATE "searches" SET "min_score" = 40 WHERE "min_score" = 70;
