CREATE TYPE "public"."alert_channel" AS ENUM('email');--> statement-breakpoint
CREATE TYPE "public"."email_frequency" AS ENUM('immediate', '15m', '30m', '1h', '3h', '6h', '12h', '1d', '7d');--> statement-breakpoint
CREATE TABLE "notification_finds" (
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"channel" "alert_channel" NOT NULL,
	"notification_id" uuid NOT NULL,
	CONSTRAINT "notification_finds_workspace_id_find_id_channel_pk" PRIMARY KEY("workspace_id","find_id","channel")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"search_id" uuid,
	"channel" "alert_channel" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempted_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	CONSTRAINT "notifications_sent_or_failed" CHECK ("notifications"."sent_at" is null or ("notifications"."attempted_at" is not null and "notifications"."failed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_frequency" "email_frequency";--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_hour" integer;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_weekday" integer;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_time_zone" text;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "email_key" uuid DEFAULT gen_random_uuid();--> statement-breakpoint
ALTER TABLE "notification_finds" ADD CONSTRAINT "notification_finds_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_finds" ADD CONSTRAINT "notification_finds_workspace_find_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."workspace_finds"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_finds_notification_id_idx" ON "notification_finds" USING btree ("notification_id");--> statement-breakpoint
CREATE INDEX "notifications_workspace_id_idx" ON "notifications" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "notifications_search_id_idx" ON "notifications" USING btree ("search_id","created_at");--> statement-breakpoint
CREATE INDEX "searches_email_next_at_idx" ON "searches" USING btree ("email_next_at");--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_email_key_unique" UNIQUE("email_key");--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_email_times" CHECK (("searches"."email_frequency" is null) = ("searches"."email_next_at" is null) and ("searches"."email_frequency" is null) = ("searches"."email_since" is null) and ("searches"."email_frequency" is not null or "searches"."email_paused_at" is null));--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_email_hour" CHECK (coalesce("searches"."email_frequency" in ('1d', '7d'), false) = ("searches"."email_hour" is not null and "searches"."email_time_zone" is not null) and "searches"."email_hour" between 0 and 23);--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_email_weekday" CHECK (coalesce("searches"."email_frequency" = '7d', false) = ("searches"."email_weekday" is not null) and "searches"."email_weekday" between 0 and 6);