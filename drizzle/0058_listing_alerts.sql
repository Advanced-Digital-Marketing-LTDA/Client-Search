CREATE TABLE "notification_businesses" (
	"workspace_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"channel" "alert_channel" NOT NULL,
	"notification_id" uuid NOT NULL,
	CONSTRAINT "notification_businesses_workspace_id_business_id_channel_pk" PRIMARY KEY("workspace_id","business_id","channel")
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_one_teller";--> statement-breakpoint
ALTER TABLE "map_watches" ADD COLUMN "notify_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "map_watches" ADD COLUMN "email_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "map_watches" ADD COLUMN "email_key" uuid DEFAULT gen_random_uuid();--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "watch_id" uuid;--> statement-breakpoint
ALTER TABLE "notification_businesses" ADD CONSTRAINT "notification_businesses_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_businesses" ADD CONSTRAINT "notification_businesses_workspace_business_fk" FOREIGN KEY ("workspace_id","business_id") REFERENCES "public"."workspace_businesses"("workspace_id","business_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notification_businesses_notification_id_idx" ON "notification_businesses" USING btree ("notification_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_watch_id_map_watches_search_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."map_watches"("search_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_watch_id_idx" ON "notifications" USING btree ("watch_id");--> statement-breakpoint
ALTER TABLE "map_watches" ADD CONSTRAINT "map_watches_email_key_unique" UNIQUE("email_key");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_one_teller" CHECK (num_nonnulls("notifications"."search_id", "notifications"."client_id", "notifications"."watch_id") <= 1);