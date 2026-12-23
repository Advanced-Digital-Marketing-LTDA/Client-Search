ALTER TABLE "search_queries" ADD COLUMN "left_off_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "credit_entries_run_id_idx" ON "credit_entries" USING btree ("run_id");