ALTER TYPE "public"."provider" ADD VALUE 'prismcrawl' BEFORE 'anthropic';--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "businesses" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "map_searches" ADD COLUMN "words" text[];--> statement-breakpoint
ALTER TABLE "map_searches" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "map_searches" ADD CONSTRAINT "map_searches_instagram" CHECK (("map_searches"."source" = 'instagram') = ("map_searches"."words" is not null) and ("map_searches"."source" = 'instagram') = ("map_searches"."country" is not null));