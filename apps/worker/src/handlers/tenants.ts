import { notificationsEmailFrom } from "@millionsend/config";
import {
  allSesTenantPauses,
  associateDomainTenant,
  clearSesTenantPause,
  findInstanceOperator,
  findSenderDomainOwner,
  isTeamSuspended,
  recordSesTenantPause,
  recordTenantAudit,
  recordTenantStatus,
  syncTenantSendingStatus,
  updateSesTenantPause,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import {
  provisionDomainTenant,
  type SesIdentityClient,
  type SesTenantClient,
  setTenantSendingStatus,
  tenantStop,
} from "@millionsend/ses";
import { asc, eq, isNull, or, sql } from "drizzle-orm";
import { sesTenantPausedMail, sesTenantResumedMail } from "../notifications/templates.js";
import type { SystemMailer } from "../system-mail.js";

export interface SyncTenantsDeps {
  clientForRegion: (region: string) => SesIdentityClient;
  /** The shared configuration set every send names; associated with each tenant. */
  configurationSet?: string | undefined;
  enabled: boolean;
  now?: Date;
}

/**
 * Hourly backfill: every domain not yet associated with its team's SES tenant
 * (rows created before tenants existed, or whose create-time association
 * failed), and every domain associated with a configuration set other than
 * the one in force now (SES_CONFIGURATION_SET changed after association — a
 * tenant send would name an unassociated set and be rejected), gets the
 * tenant created/adopted and its resources associated, then the marker
 * stamped. One domain's failure never blocks the rest.
 */
export async function syncTenants(
  db: Db,
  deps: SyncTenantsDeps,
): Promise<{ associated: number; failed: number }> {
  if (!deps.enabled) return { associated: 0, failed: 0 };
  const d = schema.domains;
  const pending = await db
    .select({ id: d.id, teamId: d.teamId, name: d.name, region: d.region })
    .from(d)
    .where(
      or(
        isNull(d.sesTenantAssociatedAt),
        sql`${d.sesTenantConfigSet} is distinct from ${deps.configurationSet ?? null}`,
      ),
    )
    .orderBy(asc(d.createdAt));
  let associated = 0;
  for (const domain of pending) {
    const ok = await associateDomainTenant(db, {
      domainId: domain.id,
      teamId: domain.teamId,
      name: domain.name,
      region: domain.region,
      configurationSet: deps.configurationSet,
      ...(deps.now ? { now: deps.now } : {}),
      provision: () =>
        provisionDomainTenant(deps.clientForRegion(domain.region), {
          teamId: domain.teamId,
          region: domain.region,
          domain: domain.name,
          configurationSet: deps.configurationSet,
        }),
    });
    if (ok) associated += 1;
  }
  return { associated, failed: pending.length - associated };
}

export interface SharedTenantDeps {
  client: SesTenantClient;
  /** The default region: mail with no domain row goes out there, so the association lives there. */
  region: string;
  sharedInboxDomain: string;
  now?: () => number;
}

const SHARED_ASSOCIATION_RETRY_MS = 60 * 60_000;

/**
 * The tenant a team's shared-domain mail names: the team id, once the shared
 * identity and the send's configuration set are associated with it. The
 * team's first shared send associates them, and so does one whose region or
 * set differs from the recorded marker. Undefined sends without a tenant:
 * the team has no shared label, or SES refused the association, after which
 * this process leaves the team alone for an hour so a full tenant quota
 * doesn't cost three control-plane calls on every send.
 */
export function sharedTenantResolver(
  db: Db,
  deps: SharedTenantDeps,
): (teamId: string, configurationSet: string | undefined) => Promise<string | undefined> {
  const failedAt = new Map<string, number>();
  const now = deps.now ?? Date.now;
  const s = schema.sharedInboxDomains;
  return async (teamId, configurationSet) => {
    const [row] = await db
      .select({ region: s.sesTenantRegion, configSet: s.sesTenantConfigSet })
      .from(s)
      .where(eq(s.teamId, teamId));
    if (!row) return undefined;
    if (row.region === deps.region && row.configSet === (configurationSet ?? null)) return teamId;
    const failed = failedAt.get(teamId);
    if (failed !== undefined && now() - failed < SHARED_ASSOCIATION_RETRY_MS) return undefined;
    try {
      await provisionDomainTenant(deps.client, {
        teamId,
        region: deps.region,
        domain: deps.sharedInboxDomain,
        configurationSet,
      });
    } catch (error) {
      failedAt.set(teamId, now());
      console.warn(
        `ses tenant: shared-domain association failed for team ${teamId} (${deps.region}); this process tries again in an hour`,
        error,
      );
      return undefined;
    }
    failedAt.delete(teamId);
    await db
      .update(s)
      .set({ sesTenantRegion: deps.region, sesTenantConfigSet: configurationSet ?? null })
      .where(eq(s.teamId, teamId));
    return teamId;
  };
}

/** Forgets the team's shared association, so its next shared send associates again. */
export async function clearSharedTenant(db: Db, teamId: string): Promise<void> {
  await db
    .update(schema.sharedInboxDomains)
    .set({ sesTenantRegion: null, sesTenantConfigSet: null })
    .where(eq(schema.sharedInboxDomains.teamId, teamId));
}

/**
 * SES refused a tenant send because a resource it names is not associated
 * with the tenant. Live sends on 2026-10-14 answered AccessDeniedException
 * "Tenant not associated with resources [<arn>, ...]"; a DISABLED tenant
 * answered MessageRejected "Sending disabled for <arn>". Kept to that exact
 * refusal: a paused or disabled tenant must never match, or its mail would be
 * resent without one.
 */
export function isTenantNotAssociated(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  return (
    name === "AccessDeniedException" &&
    /^Tenant not associated with resources\b/.test(String(message ?? ""))
  );
}

/** SES refused a tenant send because the tenant is stopped: by SES itself, or by our own suspension. */
export function isTenantStopped(error: unknown): boolean {
  const { name, message } = (error ?? {}) as { name?: unknown; message?: unknown };
  return name === "MessageRejected" && /^Sending disabled for\b/.test(String(message ?? ""));
}

export interface TenantPauseDeps {
  clientForRegion: (region: string) => SesTenantClient;
  mailer: SystemMailer;
  appBaseUrl?: string | undefined;
}

type TenantPause = { teamId: string; region: string };

async function auditPause(db: Db, { teamId, region }: TenantPause, paused: boolean) {
  console.warn(`ses tenant: SES ${paused ? "stopped" : "resumed"} team ${teamId} in ${region}`);
  await recordTenantAudit(db, {
    teamId,
    actor: "system",
    action: paused ? "team.ses_tenant_paused" : "team.ses_tenant_resumed",
    metadata: { regions: region },
  });
}

/** Mails the operator that SES stopped the team, or takes its mail again; false when that failed. */
async function mailOperator(
  db: Db,
  deps: TenantPauseDeps,
  { teamId, region }: TenantPause,
  paused: boolean,
): Promise<boolean> {
  try {
    const operator = await findInstanceOperator(db);
    if (!operator) return true;
    const [team] = await db
      .select({ name: schema.teams.name })
      .from(schema.teams)
      .where(eq(schema.teams.id, teamId));
    const from = notificationsEmailFrom();
    if (paused && from && (await findSenderDomainOwner(db, from))?.teamId === teamId) {
      // Our own mail goes through the tenant that stopped: this line is what gets out.
      console.error(
        `ses tenant: SES stopped the team that sends this instance's own mail in ${region}; account mail, this notice included, waits until it is resumed from /console/safety/${teamId}`,
      );
    }
    const content = (paused ? sesTenantPausedMail : sesTenantResumedMail)({
      team: team?.name ?? teamId,
      region,
      url: `${deps.appBaseUrl ?? ""}/console/safety/${teamId}`,
    });
    const kind = paused ? "team.ses_paused" : "team.ses_resumed";
    await deps.mailer.send(operator.email, { ...content, kind });
    return true;
  } catch (err) {
    console.error(`ses tenant: operator mail about team ${teamId} failed`, err);
    return false;
  }
}

/** Mails the operator that SES stopped the team; a mail that failed goes again at the next recheck. */
async function tellPaused(db: Db, deps: TenantPauseDeps, pause: TenantPause): Promise<void> {
  if (await mailOperator(db, deps, pause, true)) {
    await updateSesTenantPause(db, pause, { notifiedAt: new Date() });
  }
}

/** The pause is SES's doing: on record as such, audited, and the operator told. */
async function reportPause(db: Db, deps: TenantPauseDeps, pause: TenantPause): Promise<void> {
  await updateSesTenantPause(db, pause, { stoppedBy: "ses" });
  await auditPause(db, pause, true);
  await tellPaused(db, deps, pause);
}

/**
 * How long our own hold may outlive a reinstatement, or a status stay
 * unreadable, before it is reported as SES's: the tenant.status retry
 * usually lifts the one within seconds.
 */
const QUIET_PAUSE_MS = 15 * 60_000;

/**
 * SES just refused a send for the team's tenant. The first refusal records
 * the pause, which holds the team's queue and refuses new mail, and tells the
 * operator. SES is asked first: right after a reinstatement it still refuses
 * for a moment, and a team we suspended ourselves is not SES's doing. Our own
 * hold, whose ENABLED is still on its way, and a status SES would not give
 * hold the mail without a word: tenant.status lifts the one, and the recheck
 * asks again about the other.
 */
export async function noteTenantStopped(
  db: Db,
  deps: TenantPauseDeps,
  pause: TenantPause,
): Promise<void> {
  if (!(await recordSesTenantPause(db, pause))) return;
  const stop = await tenantStop(deps.clientForRegion(pause.region), {
    tenantName: pause.teamId,
  }).catch(() => "unreadable" as const);
  if (!stop || (await isTeamSuspended(db, pause.teamId))) {
    await clearSesTenantPause(db, pause);
  } else if (stop === "ses") {
    await reportPause(db, deps, pause);
  } else if (stop === "ours") {
    await updateSesTenantPause(db, pause, { stoppedBy: "ours" });
  }
}

/**
 * Asks SES about every stopped tenant, or one team's, and forgets the pauses
 * it lifted, whoever lifted them; one still standing that the operator was
 * never told of is reported, unless it is ours to lift or too fresh to tell.
 * A failed read leaves the pause as it is. Returns how many were lifted, for
 * the caller to drain their queues.
 */
export async function recheckTenantPauses(
  db: Db,
  deps: TenantPauseDeps,
  teamId?: string,
): Promise<number> {
  let lifted = 0;
  for (const { stoppedBy, notifiedAt, pausedAt, ...pause } of await allSesTenantPauses(
    db,
    teamId,
  )) {
    const stop = await tenantStop(deps.clientForRegion(pause.region), {
      tenantName: pause.teamId,
    }).catch((err: unknown) => {
      console.warn(`ses tenant: status unreadable for team ${pause.teamId}`, err);
      return "unreadable" as const;
    });
    // A row from before stopped_by existed says it by the mail alone.
    const reported = stoppedBy === "ses" || notifiedAt !== null;
    if (stop) {
      if (reported) {
        if (!notifiedAt) await tellPaused(db, deps, pause);
        continue;
      }
      const quiet =
        stop !== "ses" &&
        (Date.now() - pausedAt.getTime() < QUIET_PAUSE_MS ||
          (await isTeamSuspended(db, pause.teamId)));
      if (!quiet) await reportPause(db, deps, pause);
      continue;
    }
    if (!(await clearSesTenantPause(db, pause))) continue;
    lifted += 1;
    // Never reported, so there is nothing to call off.
    if (!reported) continue;
    await auditPause(db, pause, false);
    await mailOperator(db, deps, pause, false);
  }
  return lifted;
}

export interface TenantStatusDeps {
  clientForRegion: (region: string) => SesTenantClient;
  enabled: boolean;
}

/**
 * The tenant.status job: a team's tenant status the console could not set.
 * Throws while any region still fails, so pg-boss backs off and runs it
 * again; the audit row lands once SES has taken every region.
 */
export async function retryTenantStatus(
  db: Db,
  deps: TenantStatusDeps,
  teamId: string,
): Promise<void> {
  if (!deps.enabled) return;
  const outcome = await syncTenantSendingStatus(db, {
    teamId,
    setStatus: (region, status) =>
      setTenantSendingStatus(deps.clientForRegion(region), { tenantName: teamId, status }),
  });
  if (!outcome) return;
  if (outcome.failed.length > 0) {
    throw new Error(
      `tenant.status: ${outcome.status} still failing for team ${teamId} in ${outcome.failed.map((f) => f.region).join(", ")}`,
    );
  }
  // A suspend or reinstate that lands while these calls are in flight can be
  // overwritten by this run's older status; running again applies the newer one.
  if ((await isTeamSuspended(db, teamId)) !== (outcome.status === "DISABLED")) {
    throw new Error(
      `tenant.status: team ${teamId}'s standing changed mid-update; applying it again`,
    );
  }
  await recordTenantStatus(db, { teamId, actor: "system", outcome });
}

/** Retries exhausted: the console's audit says so; each attempt's AWS error is in the logs. */
export async function abandonTenantStatus(db: Db, teamId: string): Promise<void> {
  await recordTenantAudit(db, {
    teamId,
    actor: "system",
    action: "team.ses_tenant_update_failed",
    metadata: { retrying: false },
  });
  console.error(
    `tenant.status: gave up on team ${teamId}; set its SES tenant status by hand once the cause is fixed`,
  );
}
