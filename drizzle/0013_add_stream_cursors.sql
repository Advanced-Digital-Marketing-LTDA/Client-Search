CREATE TABLE "stream_cursors" (
	"stream" text PRIMARY KEY NOT NULL,
	"cursor" bigint NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stream_cursors_cursor_not_negative" CHECK ("stream_cursors"."cursor" >= 0)
);
