CREATE TYPE "public"."look_back" AS ENUM('1h', '6h', '24h', '3d', '7d', '30d');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('started', 'done', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."search_frequency" AS ENUM('15m', '30m', '1h', '3h', '6h', '12h', '1d', '7d');--> statement-breakpoint
CREATE TABLE "credit_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"reason" text NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_entries_amount_not_zero" CHECK ("credit_entries"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "queries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hash" text NOT NULL,
	"workspace_id" uuid,
	"provider" text NOT NULL,
	"text" text NOT NULL,
	"exclusions" text[] NOT NULL,
	"sites" text[] NOT NULL,
	"frequency" "search_frequency" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"covered_until" timestamp with time zone NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	CONSTRAINT "queries_hash_unique" UNIQUE("hash"),
	CONSTRAINT "queries_hash_is_sha256" CHECK ("queries"."hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "query_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"query_id" uuid NOT NULL,
	"search_id" uuid,
	"since" timestamp with time zone NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"status" "run_status" DEFAULT 'started' NOT NULL,
	"calls" integer,
	"posts_fetched" integer,
	"finds" integer,
	"error" text,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "query_runs_span" CHECK ("query_runs"."since" < "query_runs"."until"),
	CONSTRAINT "query_runs_finished_when_ended" CHECK (("query_runs"."status" = 'started') = ("query_runs"."finished_at" is null))
);
--> statement-breakpoint
CREATE TABLE "search_queries" (
	"search_id" uuid NOT NULL,
	"query_id" uuid NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"backfilled_at" timestamp with time zone,
	CONSTRAINT "search_queries_search_id_query_id_pk" PRIMARY KEY("search_id","query_id")
);
--> statement-breakpoint
CREATE TABLE "searches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phrases" text[] NOT NULL,
	"exclusions" text[] NOT NULL,
	"routes" jsonb NOT NULL,
	"look_back" "look_back" NOT NULL,
	"frequency" "search_frequency" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paused_at" timestamp with time zone,
	CONSTRAINT "searches_has_phrases" CHECK (cardinality("searches"."phrases") >= 1)
);
--> statement-breakpoint
CREATE TABLE "usage_days" (
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"provider" text NOT NULL,
	"calls" integer NOT NULL,
	"posts_fetched" integer NOT NULL,
	"credits" integer NOT NULL,
	CONSTRAINT "usage_days_workspace_id_day_provider_pk" PRIMARY KEY("workspace_id","day","provider"),
	CONSTRAINT "usage_days_not_negative" CHECK ("usage_days"."calls" >= 0 and "usage_days"."posts_fetched" >= 0 and "usage_days"."credits" >= 0)
);
--> statement-breakpoint
ALTER TABLE "finds" ALTER COLUMN "title" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "finds" ALTER COLUMN "snippet" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_finds" ADD COLUMN "search_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_entries" ADD CONSTRAINT "credit_entries_run_id_query_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."query_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "queries" ADD CONSTRAINT "queries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_runs" ADD CONSTRAINT "query_runs_query_id_queries_id_fk" FOREIGN KEY ("query_id") REFERENCES "public"."queries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_runs" ADD CONSTRAINT "query_runs_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_queries" ADD CONSTRAINT "search_queries_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_queries" ADD CONSTRAINT "search_queries_query_id_queries_id_fk" FOREIGN KEY ("query_id") REFERENCES "public"."queries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_days" ADD CONSTRAINT "usage_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_entries_workspace_id_idx" ON "credit_entries" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "queries_next_run_at_idx" ON "queries" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "query_runs_query_id_idx" ON "query_runs" USING btree ("query_id","started_at");--> statement-breakpoint
CREATE INDEX "search_queries_query_id_idx" ON "search_queries" USING btree ("query_id");--> statement-breakpoint
CREATE INDEX "searches_workspace_id_idx" ON "searches" USING btree ("workspace_id");--> statement-breakpoint
ALTER TABLE "workspace_finds" ADD CONSTRAINT "workspace_finds_search_id_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."searches"("id") ON DELETE set null ON UPDATE no action;