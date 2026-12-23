CREATE TABLE "search_usage_days" (
	"search_id" uuid NOT NULL,
	"day" date NOT NULL,
	"calls" integer NOT NULL,
	"posts_fetched" integer NOT NULL,
	"credits" integer NOT NULL,
	CONSTRAINT "search_usage_days_search_id_day_pk" PRIMARY KEY("search_id","day"),
	CONSTRAINT "search_usage_days_not_negative" CHECK ("search_usage_days"."calls" >= 0 and "search_usage_days"."posts_fetched" >= 0 and "search_usage_days"."credits" >= 0)
);
--> statement-breakpoint
ALTER TABLE "search_usage_days" ADD CONSTRAINT "search_usage_days_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE cascade ON UPDATE no action;