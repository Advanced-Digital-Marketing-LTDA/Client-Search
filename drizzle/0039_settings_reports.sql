CREATE TABLE "settings_reports" (
	"process" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"groups" jsonb NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL
);
