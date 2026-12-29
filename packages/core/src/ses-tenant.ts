import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type AuditActor, recordAudit } from "./audit.js";

/**
 * Records that a domain's SES resources are associated with its team's tenant
 * (named by the team id): the send path starts passing TenantName, and the
 * backfill skips the row.
 */
export async function markDomainTenantAssociated(
  db: Db,
  params: { domainId: string; teamId: string; configurationSet?: string | undefined; now?: Date },
): Promise<void> {
  const now = params.now ?? new Date();
  await db
    .update(schema.domains)
    .set({ sesTenantAssociatedAt: now, sesTenantConfigSet: params.configurationSet ?? null })
    .where(eq(schema.domains.id, params.domainId));
  await db
    .update(schema.teams)
    .set({ sesTenantName: params.teamId })
    .where(and(eq(schema.teams.id, params.teamId), isNull(schema.teams.sesTenantName)));
}

/**
 * Runs the SES-side association (injected: core does not depend on the SES
 * package) and stamps the row on success. Best-effort by design: a failure
 * is logged and leaves the marker null, so domain creation never fails on it
 * and the hourly tenants.sync retries. Returns whether the row was stamped.
 */
export async function associateDomainTenant(
  db: Db,
  params: {
    domainId: string;
    teamId: string;
    name: string;
    region: string;
    /** The configuration set the provisioner associates; recorded on the row. */
    configurationSet?: string | undefined;
    provision: () => Promise<void>;
    now?: Date;
  },
): Promise<boolean> {
  try {
    await params.provision();
  } catch (error) {
    console.warn(
      `ses tenant: association failed for ${params.name} (${params.region}); tenants.sync retries hourly`,
      error,
    );
    return false;
  }
  await markDomainTenantAssociated(db, {
    domainId: params.domainId,
    teamId: params.teamId,
    configurationSet: params.configurationSet,
    ...(params.now ? { now: params.now } : {}),
  });
  return true;
}

/** The customer-managed sending status a team's tenant follows: DISABLED while the team is suspended. */
export type TenantSendingStatus = "ENABLED" | "DISABLED";

export interface TenantStatusOutcome {
  status: TenantSendingStatus;
  /** Regions SES confirmed. */
  updated: string[];
  /** Regions ENABLED left alone: SES's own reputation policy has the team stopped there. */
  held: string[];
  /** Regions whose call failed, by error name only: an AWS message carries ARNs and the account id. */
  failed: { region: string; error: string }[];
}

/**
 * Sets the team's SES tenant to DISABLED while the team is suspended and to
 * ENABLED otherwise, in every region the team has a domain in and in the one
 * its shared-domain mail was associated in (each is what creates the tenant
 * there). ENABLED skips a region SES itself had stopped the team in before it
 * was last reinstated: SES stops a tenant through the same field, and lifting
 * that is the operator's call (console.teams.resumeSes). A pause recorded
 * since may be our own DISABLED that ENABLED has yet to replace. `setStatus`
 * answers whether SES's reputation policy has the tenant stopped; that goes
 * on record here, since our DISABLED leaves no trace of it at SES. The team
 * is read at call time, so a late retry applies the
 * operator's latest decision. The SES call is injected (core does not depend
 * on the SES package) and one region's failure never stops the others. Null
 * when there is nothing to update.
 */
export async function syncTenantSendingStatus(
  db: Db,
  params: {
    teamId: string;
    setStatus: (region: string, status: TenantSendingStatus) => Promise<boolean>;
  },
): Promise<TenantStatusOutcome | null> {
  const [team] = await db
    .select({ suspendedAt: schema.teams.suspendedAt })
    .from(schema.teams)
    .where(eq(schema.teams.id, params.teamId));
  const domains = await db
    .selectDistinct({ region: schema.domains.region })
    .from(schema.domains)
    .where(eq(schema.domains.teamId, params.teamId));
  const [shared] = await db
    .select({ region: schema.sharedInboxDomains.sesTenantRegion })
    .from(schema.sharedInboxDomains)
    .where(eq(schema.sharedInboxDomains.teamId, params.teamId));
  if (!team) return null;
  const status: TenantSendingStatus = team.suspendedAt ? "DISABLED" : "ENABLED";
  const stopped = status === "ENABLED" ? await stoppedBeforeReinstatement(db, params.teamId) : [];
  const regions = [
    ...new Set([...domains.map((d) => d.region), ...(shared?.region ? [shared.region] : [])]),
  ]
    .filter((region) => !stopped.includes(region))
    .sort();
  if (regions.length === 0) return null;
  const results = await Promise.all(
    regions.map(async (region) => {
      try {
        const byPolicy = await params.setStatus(region, status);
        if (byPolicy) await recordSesTenantPause(db, { teamId: params.teamId, region });
        return { region, error: null, held: byPolicy && status === "ENABLED" };
      } catch (error) {
        console.warn(`ses tenant: ${status} failed for team ${params.teamId} in ${region}`, error);
        const name = (error as { name?: string } | null)?.name ?? "Error";
        return { region, error: name, held: false };
      }
    }),
  );
  return {
    status,
    updated: results.filter((r) => r.error === null && !r.held).map((r) => r.region),
    held: results.filter((r) => r.held).map((r) => r.region),
    failed: results.flatMap(({ region, error }) => (error === null ? [] : [{ region, error }])),
  };
}

/**
 * A tenant status audit row, for the operator alone. team_id stays null so
 * the team's own audit never lists it: a phishing suspension is silent, and
 * this row would tell the team its tenant was disabled. As with
 * content.revealed, the target and `team` name the team in the console.
 */
export async function recordTenantAudit(
  db: Db,
  params: {
    teamId: string;
    actor: AuditActor;
    action:
      | "team.ses_tenant_updated"
      | "team.ses_tenant_update_failed"
      | "team.ses_tenant_paused"
      | "team.ses_tenant_resumed";
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  // A failed name lookup still writes the row, as recordAudit never fails its caller.
  const [team] = await db
    .select({ name: schema.teams.name })
    .from(schema.teams)
    .where(eq(schema.teams.id, params.teamId))
    .catch(() => []);
  await recordAudit(db, {
    teamId: null,
    actor: params.actor,
    action: params.action,
    target: { type: "team", id: params.teamId },
    metadata: { team: team?.name, ...params.metadata },
  });
}

/**
 * The audit row of one sync: the tenant updated everywhere, or failed
 * somewhere, which the caller has handed to the worker's tenant.status retry.
 */
export function recordTenantStatus(
  db: Db,
  params: { teamId: string; actor: AuditActor; outcome: TenantStatusOutcome },
): Promise<void> {
  const { outcome } = params;
  const failed = outcome.failed.length > 0;
  return recordTenantAudit(db, {
    teamId: params.teamId,
    actor: params.actor,
    action: failed ? "team.ses_tenant_update_failed" : "team.ses_tenant_updated",
    metadata: {
      status: outcome.status,
      regions: outcome.updated.join(", "),
      ...(outcome.held.length > 0 ? { held: outcome.held.join(", ") } : {}),
      ...(failed
        ? {
            failed: outcome.failed.map((f) => `${f.region} (${f.error})`).join(", "),
            retrying: true,
          }
        : {}),
    },
  });
}

/**
 * The regions where the team's tenant is stopped, and by whom.
 * ponytail: one region stops the team's mail in all of them, since a send is
 * admitted before its domain is known; key the hold by the domain's region if
 * a team that sends from two ever needs one to go on.
 */
export async function sesTenantPauses(
  db: Db,
  teamId: string,
): Promise<{ region: string; pausedAt: Date; stoppedBy: "ours" | "ses" | null }[]> {
  const p = schema.sesTenantPauses;
  return db
    .select({ region: p.region, pausedAt: p.pausedAt, stoppedBy: p.stoppedBy })
    .from(p)
    .where(eq(p.teamId, teamId))
    .orderBy(p.region);
}

/** The regions SES had stopped the team in when an operator last reinstated it; all of them if none did. */
async function stoppedBeforeReinstatement(db: Db, teamId: string): Promise<string[]> {
  const pauses = (await sesTenantPauses(db, teamId)).filter((p) => p.stoppedBy !== "ours");
  if (pauses.length === 0) return [];
  const a = schema.auditLog;
  const [reinstated] = await db
    .select({ at: sql<Date | null>`max(${a.createdAt})`.mapWith(a.createdAt) })
    .from(a)
    .where(and(eq(a.teamId, teamId), eq(a.action, "team.reinstated")));
  const at = reinstated?.at;
  return pauses.filter((p) => !at || p.pausedAt < at).map((p) => p.region);
}

/** Every stopped tenant, or one team's, for the check that asks SES whether it still is. */
export async function allSesTenantPauses(
  db: Db,
  teamId?: string,
): Promise<(typeof schema.sesTenantPauses.$inferSelect)[]> {
  const p = schema.sesTenantPauses;
  return db
    .select()
    .from(p)
    .where(teamId ? eq(p.teamId, teamId) : undefined);
}

/** Notes on the pause who stopped the tenant, or that the operator's mail about it went out. */
export async function updateSesTenantPause(
  db: Db,
  params: { teamId: string; region: string },
  set: { stoppedBy: "ours" | "ses" } | { notifiedAt: Date },
): Promise<void> {
  const p = schema.sesTenantPauses;
  await db
    .update(p)
    .set(set)
    .where(and(eq(p.teamId, params.teamId), eq(p.region, params.region)));
}

/** Records a pause; true for the one caller that found it first. */
export async function recordSesTenantPause(
  db: Db,
  params: { teamId: string; region: string },
): Promise<boolean> {
  const rows = await db
    .insert(schema.sesTenantPauses)
    .values(params)
    .onConflictDoNothing()
    .returning({ region: schema.sesTenantPauses.region });
  return rows.length > 0;
}

/** Forgets the pause; true when there was one. */
export async function clearSesTenantPause(
  db: Db,
  params: { teamId: string; region: string },
): Promise<boolean> {
  const p = schema.sesTenantPauses;
  const rows = await db
    .delete(p)
    .where(and(eq(p.teamId, params.teamId), eq(p.region, params.region)))
    .returning({ region: p.region });
  return rows.length > 0;
}
