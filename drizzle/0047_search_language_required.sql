ALTER TABLE "queries" ALTER COLUMN "language" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "searches" ALTER COLUMN "language" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "search_language" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "find_scores" ADD CONSTRAINT "find_scores_priced_in" CHECK (("find_scores"."budget_unit" is null) = ("find_scores"."budget_currency" is null));