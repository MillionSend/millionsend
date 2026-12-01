ALTER TABLE "monitor_samples" ADD COLUMN IF NOT EXISTS "content_key" text;--> statement-breakpoint
-- IF NOT EXISTS: an operator may build this CONCURRENTLY under the same name before deploying.
CREATE INDEX IF NOT EXISTS "monitor_samples_team_content_idx" ON "monitor_samples" USING btree ("team_id","content_key","created_at") WHERE "monitor_samples"."content_key" is not null;