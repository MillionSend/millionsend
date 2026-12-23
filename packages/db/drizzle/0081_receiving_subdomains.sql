ALTER TABLE "domains" ADD COLUMN "receiving_subdomains" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "domains_name_idx" ON "domains" USING btree ("name");