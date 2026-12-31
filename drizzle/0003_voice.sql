CREATE TYPE "public"."call_kind" AS ENUM('MISSED', 'VOICE_AGENT');--> statement-breakpoint
CREATE TYPE "public"."conversation_channel" AS ENUM('SMS', 'VOICE');--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "kind" "call_kind" DEFAULT 'MISSED' NOT NULL;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "ended_reason" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "duration_sec" integer;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "recording_url" text;--> statement-breakpoint
ALTER TABLE "calls" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "channel" "conversation_channel" DEFAULT 'SMS' NOT NULL;