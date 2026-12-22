CREATE TABLE "reply_ideas" (
	"workspace_id" uuid NOT NULL,
	"find_id" uuid NOT NULL,
	"text" text,
	"started_at" timestamp with time zone NOT NULL,
	"written_at" timestamp with time zone,
	"charge_id" uuid,
	CONSTRAINT "reply_ideas_workspace_id_find_id_pk" PRIMARY KEY("workspace_id","find_id"),
	CONSTRAINT "reply_ideas_written_with_text" CHECK (("reply_ideas"."text" is null) = ("reply_ideas"."written_at" is null))
);
--> statement-breakpoint
ALTER TABLE "reply_ideas" ADD CONSTRAINT "reply_ideas_charge_id_credit_entries_id_fk" FOREIGN KEY ("charge_id") REFERENCES "public"."credit_entries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_ideas" ADD CONSTRAINT "reply_ideas_find_score_fk" FOREIGN KEY ("workspace_id","find_id") REFERENCES "public"."find_scores"("workspace_id","find_id") ON DELETE cascade ON UPDATE no action;