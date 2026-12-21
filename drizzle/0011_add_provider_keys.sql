CREATE TYPE "public"."provider" AS ENUM('perplexity', 'xai', 'brightdata', 'dataforseo', 'gemini', 'parallel', 'youcom', 'brave', 'tavily', 'exa', 'anthropic', 'telegram');--> statement-breakpoint
CREATE TABLE "provider_keys" (
	"workspace_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"sealed" "bytea" NOT NULL,
	"saved_at" timestamp with time zone NOT NULL,
	CONSTRAINT "provider_keys_workspace_id_provider_pk" PRIMARY KEY("workspace_id","provider")
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "lifetime_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_keys" ADD CONSTRAINT "provider_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;