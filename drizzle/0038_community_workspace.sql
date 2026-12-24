ALTER TABLE "workspace_finds" DROP CONSTRAINT "workspace_finds_community_id_communities_id_fk";
--> statement-breakpoint
ALTER TABLE "workspace_finds" ADD CONSTRAINT "workspace_finds_community_fk" FOREIGN KEY ("workspace_id","community_id") REFERENCES "public"."communities"("workspace_id","id") ON DELETE SET NULL ("community_id") ON UPDATE no action;