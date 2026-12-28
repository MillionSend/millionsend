import { pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { teams } from "./teams.js";

/**
 * A team's SES tenant that SES itself stopped, by the region SES stopped it
 * in: its reputation policy, or AWS Trust & Safety. Written when SES refuses
 * a send for it, deleted once SES reports the tenant sending again.
 */
export const sesTenantPauses = pgTable(
  "ses_tenant_pauses",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    region: text("region").notNull(),
    pausedAt: timestamp("paused_at", { withTimezone: true }).notNull().defaultNow(),
    // When the operator's mail about it went out; null until one does.
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.region] })],
);
