ALTER TABLE "domains" ADD COLUMN "cloudflare_zone_id" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "cloudflare_subdomain_id" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "provider_records" jsonb;