CREATE TYPE "public"."currency" AS ENUM('USD', 'BRL', 'EUR');--> statement-breakpoint
CREATE TYPE "public"."search_language" AS ENUM('en', 'es', 'pt');--> statement-breakpoint
ALTER TABLE "find_scores" ADD COLUMN "budget_currency" "currency";--> statement-breakpoint
ALTER TABLE "queries" ADD COLUMN "language" "search_language" DEFAULT 'en';--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "language" "search_language" DEFAULT 'en';--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "search_language" "search_language" DEFAULT 'en';--> statement-breakpoint
-- Every budget so far was in dollars.
UPDATE "find_scores" SET "budget_currency" = 'USD' WHERE "budget_unit" IS NOT NULL;--> statement-breakpoint
UPDATE "searches" SET "min_budgets" = (SELECT jsonb_agg(minimum || '{"currency": "USD"}' ORDER BY at) FROM jsonb_array_elements("min_budgets") WITH ORDINALITY AS listed(minimum, at)) WHERE jsonb_array_length("min_budgets") > 0;