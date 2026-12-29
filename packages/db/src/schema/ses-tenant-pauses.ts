import { pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { teams } from "./teams.js";

/**
 * A team's stopped SES tenant, by region: SES's reputation policy stopped it,
 * AWS did, or our own hold outlived a reinstatement for a moment. Written
 * when SES refuses a send for it or the policy's stop is found as we set its
 * status, deleted once SES reports the tenant sending again.
 */
export const sesTenantPauses = pgTable(
  "ses_tenant_pauses",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true }).notNull().defaultNow(),
    // Who stopped it, as last read and audited; null until SES has said.
    stoppedBy: text("stopped_by").$type<"ours" | "ses">(),
    // When the operator's mail about it went out; null until one does.
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.region] })],
);
