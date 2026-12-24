CREATE TABLE "client_reports" (
	"client_id" uuid NOT NULL,
	"month" date NOT NULL,
	"client_name" text NOT NULL,
	"share_key" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "client_reports_client_id_month_pk" PRIMARY KEY("client_id","month"),
	CONSTRAINT "client_reports_share_key_unique" UNIQUE("share_key"),
	CONSTRAINT "client_reports_month" CHECK (extract(day from "client_reports"."month") = 1)
);
--> statement-breakpoint
ALTER TABLE "client_reports" ADD CONSTRAINT "client_reports_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE cascade ON UPDATE no action;