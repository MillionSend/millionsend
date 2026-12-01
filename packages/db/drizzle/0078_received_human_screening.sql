CREATE TYPE "public"."inbox_warning" AS ENUM('phishing', 'credential_lure', 'image_lure', 'payment_request', 'hidden_text', 'scam', 'malware');--> statement-breakpoint
CREATE TYPE "public"."inbox_flag_action" AS ENUM('warn', 'quarantine');--> statement-breakpoint
ALTER TABLE "received_email_inboxes" ADD COLUMN "warning" "inbox_warning";--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "inbox_flag_action" "inbox_flag_action" DEFAULT 'warn' NOT NULL;--> statement-breakpoint
-- Every inbox gets flag_action. People's inboxes could never turn screening
-- on before, so they all take the new default: strangers' mail screened, a
-- flag delivered with a warning.
UPDATE "inboxes" SET "safety" = CASE
  WHEN "kind" = 'agent' THEN "safety" || '{"flag_action": "quarantine"}'::jsonb
  ELSE "safety" || '{"flag_action": "warn", "screening": true}'::jsonb
END;
