CREATE TYPE "public"."checkout_outcome" AS ENUM('paid', 'expired', 'failed');--> statement-breakpoint
CREATE TABLE "billing_accounts" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"subscription_id" text,
	"subscription_status" text,
	"renews_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_accounts_customer_id_unique" UNIQUE("customer_id"),
	CONSTRAINT "billing_accounts_subscription_id_unique" UNIQUE("subscription_id"),
	CONSTRAINT "billing_accounts_subscription_whole" CHECK (("billing_accounts"."subscription_id" is null) = ("billing_accounts"."subscription_status" is null) and ("billing_accounts"."subscription_id" is null) = ("billing_accounts"."renews_at" is null))
);
--> statement-breakpoint
CREATE TABLE "checkouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"product" text NOT NULL,
	"session_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"outcome" "checkout_outcome",
	"closed_at" timestamp with time zone,
	CONSTRAINT "checkouts_session_id_unique" UNIQUE("session_id"),
	CONSTRAINT "checkouts_closed_with_outcome" CHECK (("checkouts"."outcome" is null) = ("checkouts"."closed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "credit_entries" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD COLUMN "expired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD COLUMN "charged_before" integer;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkouts" ADD CONSTRAINT "checkouts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkouts_workspace_id_idx" ON "checkouts" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "checkouts_one_open" ON "checkouts" USING btree ("workspace_id","product") WHERE "checkouts"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "credit_entries_expires_at_idx" ON "credit_entries" USING btree ("expires_at") WHERE "credit_entries"."expired_at" is null and "credit_entries"."expires_at" is not null;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_source_unique" UNIQUE("source");--> statement-breakpoint
ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_only_grants_expire" CHECK (("credit_entries"."expires_at" is null or "credit_entries"."amount" > 0) and ("credit_entries"."expired_at" is null or "credit_entries"."expires_at" is not null) and ("credit_entries"."expires_at" is null) = ("credit_entries"."charged_before" is null));