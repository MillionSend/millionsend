-- inboxes first, the order a running app's sends and deliveries lock the two in.
ALTER TABLE "inboxes" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "emails" ADD COLUMN "forward_of" uuid;--> statement-breakpoint
-- One transaction writes a forward's email.sent row and its original's
-- email.forwarded row, so the two carry the same now().
UPDATE "emails" SET "forward_of" = f."email_id" FROM "inbox_activity" f JOIN "inbox_activity" s ON s."inbox_id" = f."inbox_id" AND s."created_at" = f."created_at" AND s."thread_id" = f."thread_id" AND s."action" = 'email.sent' WHERE f."action" = 'email.forwarded' AND "emails"."id" = s."email_id";
