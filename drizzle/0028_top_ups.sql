CREATE TABLE "top_ups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"pack" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"charging_at" timestamp with time zone,
	"outcome" "checkout_outcome",
	"closed_at" timestamp with time zone,
	CONSTRAINT "top_ups_closed_with_outcome" CHECK (("top_ups"."outcome" is null) = ("top_ups"."closed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "top_up_pack" text;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "top_up_below" integer;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "top_up_most" integer;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD COLUMN "top_up_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "top_ups" ADD CONSTRAINT "top_ups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "top_ups_workspace_id_idx" ON "top_ups" USING btree ("workspace_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "top_ups_one_open" ON "top_ups" USING btree ("workspace_id") WHERE "top_ups"."closed_at" is null;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_top_up_whole" CHECK (("billing_accounts"."top_up_pack" is null) = ("billing_accounts"."top_up_below" is null) and ("billing_accounts"."top_up_pack" is null) = ("billing_accounts"."top_up_most" is null) and ("billing_accounts"."top_up_since" is null or "billing_accounts"."top_up_pack" is not null));