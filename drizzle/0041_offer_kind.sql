CREATE TYPE "public"."offer_kind" AS ENUM('service', 'product');--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "sells" "offer_kind" DEFAULT 'service';