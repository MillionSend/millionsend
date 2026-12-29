CREATE TABLE "ses_tenant_pauses" (
	"team_id" uuid NOT NULL,
	"region" text NOT NULL,
	"paused_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notified_at" timestamp with time zone,
	CONSTRAINT "ses_tenant_pauses_team_id_region_pk" PRIMARY KEY("team_id","region")
);
--> statement-breakpoint
ALTER TABLE "ses_tenant_pauses" ADD CONSTRAINT "ses_tenant_pauses_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;