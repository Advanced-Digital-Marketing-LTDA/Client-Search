ALTER TABLE "searches" ADD CONSTRAINT "searches_id_workspace_id_unique" UNIQUE("id","workspace_id");--> statement-breakpoint
ALTER TABLE "find_ratings" DROP CONSTRAINT "find_ratings_search_id_searches_id_fk";
--> statement-breakpoint
ALTER TABLE "find_ratings" ADD CONSTRAINT "find_ratings_search_fk" FOREIGN KEY ("search_id","workspace_id") REFERENCES "public"."searches"("id","workspace_id") ON DELETE cascade ON UPDATE no action;