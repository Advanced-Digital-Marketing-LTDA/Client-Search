CREATE TABLE "client_days" (
	"client_id" uuid NOT NULL,
	"day" date NOT NULL,
	"wanted" integer NOT NULL,
	"picked" integer NOT NULL,
	CONSTRAINT "client_days_client_id_day_pk" PRIMARY KEY("client_id","day"),
	CONSTRAINT "client_days_counts" CHECK ("client_days"."wanted" >= 1 and "client_days"."picked" between 0 and "client_days"."wanted")
);
--> statement-breakpoint
CREATE TABLE "client_tasks" (
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"client_id" uuid NOT NULL,
	"day" date NOT NULL,
	CONSTRAINT "client_tasks_workspace_id_find_id_pk" PRIMARY KEY("workspace_id","find_id")
);
--> statement-breakpoint
CREATE TABLE "clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"tasks_per_day" integer NOT NULL,
	"hour" integer NOT NULL,
	"time_zone" text NOT NULL,
	"next_at" timestamp with time zone NOT NULL,
	"notify" boolean NOT NULL,
	"email" boolean NOT NULL,
	"email_key" uuid DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clients_email_key_unique" UNIQUE("email_key"),
	CONSTRAINT "clients_tasks_per_day" CHECK ("clients"."tasks_per_day" between 1 and 10),
	CONSTRAINT "clients_hour" CHECK ("clients"."hour" between 0 and 23)
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "client_id" uuid;--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "client_id" uuid;--> statement-breakpoint
ALTER TABLE "client_days" ADD CONSTRAINT "client_days_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_tasks" ADD CONSTRAINT "client_tasks_workspace_find_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."workspace_finds"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_tasks" ADD CONSTRAINT "client_tasks_client_day_fk" FOREIGN KEY ("client_id","day") REFERENCES "public"."client_days"("client_id","day") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clients" ADD CONSTRAINT "clients_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "client_tasks_client_day_idx" ON "client_tasks" USING btree ("client_id","day");--> statement-breakpoint
CREATE INDEX "clients_workspace_id_idx" ON "clients" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "clients_next_at_idx" ON "clients" USING btree ("next_at");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_client_id_idx" ON "notifications" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "searches_client_id_idx" ON "searches" USING btree ("client_id");--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_one_teller" CHECK ("notifications"."search_id" is null or "notifications"."client_id" is null);--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_client_alerts" CHECK ("searches"."client_id" is null or ("searches"."email_frequency" is null and "searches"."notify_since" is null));