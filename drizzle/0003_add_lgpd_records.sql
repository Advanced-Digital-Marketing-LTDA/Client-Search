CREATE TYPE "public"."incident_decision" AS ENUM('undecided', 'report', 'no_report');--> statement-breakpoint
CREATE TYPE "public"."removal_kind" AS ENUM('url', 'handle');--> statement-breakpoint
CREATE TABLE "access_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "access_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid NOT NULL,
	"ip" text NOT NULL,
	"method" text NOT NULL,
	"route" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "expired_finds" (
	"url_hash" text PRIMARY KEY NOT NULL,
	"expired_at" timestamp with time zone NOT NULL,
	CONSTRAINT "expired_finds_url_hash_is_sha256" CHECK ("expired_finds"."url_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "removals" (
	"hash" text PRIMARY KEY NOT NULL,
	"kind" "removal_kind" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "removals_hash_is_sha256" CHECK ("removals"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "security_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"summary" text NOT NULL,
	"occurred_at" timestamp with time zone,
	"discovered_at" timestamp with time zone NOT NULL,
	"data_affected" text NOT NULL,
	"people_affected" integer,
	"risks" text NOT NULL,
	"measures" text NOT NULL,
	"decision" "incident_decision" DEFAULT 'undecided' NOT NULL,
	"decision_reason" text,
	"delay_reason" text,
	"reported_to_anpd_at" timestamp with time zone,
	"users_notified_at" timestamp with time zone,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "security_incidents_people_affected_not_negative" CHECK ("security_incidents"."people_affected" >= 0),
	CONSTRAINT "security_incidents_decision_has_reason" CHECK ("security_incidents"."decision" = 'undecided' or "security_incidents"."decision_reason" is not null),
	CONSTRAINT "security_incidents_report_needs_decision" CHECK ("security_incidents"."reported_to_anpd_at" is null or "security_incidents"."decision" = 'report')
);
--> statement-breakpoint
ALTER TABLE "security_incidents" ADD CONSTRAINT "security_incidents_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_logs_created_at_idx" ON "access_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "access_logs_user_id_created_at_idx" ON "access_logs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "security_incidents_discovered_at_idx" ON "security_incidents" USING btree ("discovered_at");