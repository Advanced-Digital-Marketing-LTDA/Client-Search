CREATE TABLE "business_profiles" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"industry" text NOT NULL,
	"services" text NOT NULL,
	"rates" text,
	"area" text,
	"portfolio" text[] NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "business_profiles" ADD CONSTRAINT "business_profiles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;