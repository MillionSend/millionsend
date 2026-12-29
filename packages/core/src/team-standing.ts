import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { recordAudit } from "./audit.js";
import { recordContactActivity } from "./contact-activities.js";
import { type DeliverabilityReason, fetchDeliverabilityHealth } from "./deliverability.js";
import { OPERATOR_PARK_REASONS } from "./screening.js";
import { sesTenantPauses } from "./ses-tenant.js";
import { unsubscribeSuspendedMembers } from "./system-contacts.js";

export type SuspensionReason = (typeof schema.suspensionReasonEnum.enumValues)[number];
export const SUSPENSION_REASONS = schema.suspensionReasonEnum.enumValues;

/**
 * Suspensions the team must not learn of: no automated mail about it goes
 * out, billing included, and its people cannot start another team.
 */
export const SILENT_SUSPENSIONS: readonly string[] = ["phishing", "review"];

/**
 * Suspensions over the rules (abuse), which take the team's people off the
 * instance's own contact list and keep their sign-up records 12 months past
 * their deletion. A review hold is still pending a verdict, and non_payment
 * is a billing state.
 */
export const ABUSE_SUSPENSIONS: readonly SuspensionReason[] = ["manual", "reputation", "phishing"];

/** Whether the team row is under a silent suspension. */
export function isSilentlySuspended(team: {
  suspendedAt: Date | null;
  suspensionReason: string | null;
}): boolean {
  return team.suspendedAt !== null && SILENT_SUSPENSIONS.includes(team.suspensionReason ?? "");
}

/** The operator overrides on a team that every send surface honours. */
export interface TeamStanding {
  suspended: { at: Date; reason: SuspensionReason; note: string | null } | null;
  broadcastsPausedByOperatorAt: Date | null;
  dailySendCeiling: number | null;
}

/** The columns fetchTeamStanding reads, for callers that already select the team row. */
export const STANDING_COLUMNS = {
  suspendedAt: schema.teams.suspendedAt,
  suspensionReason: schema.teams.suspensionReason,
  suspensionNote: schema.teams.suspensionNote,
  broadcastsPausedByOperatorAt: schema.teams.broadcastsPausedByOperatorAt,
  dailySendCeiling: schema.teams.dailySendCeiling,
} as const;

export function teamStandingOf(row: {
  suspendedAt: Date | null;
  suspensionReason: SuspensionReason | null;
  suspensionNote: string | null;
  broadcastsPausedByOperatorAt: Date | null;
  dailySendCeiling: number | null;
}): TeamStanding {
  return {
    suspended:
      row.suspendedAt && row.suspensionReason
        ? { at: row.suspendedAt, reason: row.suspensionReason, note: row.suspensionNote }
        : null,
    broadcastsPausedByOperatorAt: row.broadcastsPausedByOperatorAt,
    dailySendCeiling: row.dailySendCeiling,
  };
}

/**
 * Whether the team's links in mail already delivered stop leading anywhere:
 * tracked clicks, and the hosted unsubscribe page's hop to the team's site.
 * An unpaid invoice says nothing about the mail, so it leaves them working.
 */
export function linksDisabled(standing: TeamStanding): boolean {
  return standing.suspended !== null && standing.suspended.reason !== "non_payment";
}

/** A team's operator overrides; null when the team does not exist. */
export async function fetchTeamStanding(db: Db, teamId: string): Promise<TeamStanding | null> {
  const [row] = await db
    .select(STANDING_COLUMNS)
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  return row ? teamStandingOf(row) : null;
}

/**
 * Read per send rather than carried on the API key: a suspension must bite
 * on the next message, not the next authentication.
 */
export async function isTeamSuspended(db: Db, teamId: string): Promise<boolean> {
  const [row] = await db
    .select({ suspendedAt: schema.teams.suspendedAt })
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  return row?.suspendedAt != null;
}

/**
 * Suspends a team; every send surface reads the row per send. A standing
 * suspension keeps its original suspended_at and takes the new reason,
 * unless `ifNotSuspended` leaves it as it is. True when the row changed; the
 * audit, mail, flag and SES tenant are the caller's.
 *
 * Moving into a suspension over the rules unsubscribes the team's people in
 * the same transaction, so a retry after a failure never finds the team
 * suspended and its people still subscribed. A suspension already over the
 * rules has done it once: a person who opted back in since stays in.
 *
 * Any suspension but a review hold cancels the mail parked for an operator,
 * for a review hold or by the Free fuse, in the same transaction and
 * audited, so a later reinstatement or release never drains lures held
 * before it.
 */
export async function suspendTeam(
  db: Db,
  input: {
    teamId: string;
    reason: SuspensionReason;
    note?: string | null | undefined;
    now?: Date | undefined;
    ifNotSuspended?: boolean | undefined;
  },
): Promise<boolean> {
  const t = schema.teams;
  const timeline = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ reason: t.suspensionReason })
      .from(t)
      .where(eq(t.id, input.teamId))
      .for("update");
    const changed = await tx
      .update(t)
      .set({
        suspendedAt: sql`coalesce(${t.suspendedAt}, ${input.now ?? new Date()})`,
        suspensionReason: input.reason,
        suspensionNote: input.note ?? null,
      })
      .where(and(eq(t.id, input.teamId), input.ifNotSuspended ? isNull(t.suspendedAt) : undefined))
      .returning({ id: t.id });
    if (changed.length === 0) return null;
    const e = schema.emails;
    const canceled =
      input.reason === "review"
        ? []
        : await tx
            .update(e)
            .set({ latestStatus: "canceled" })
            .where(
              and(
                eq(e.teamId, input.teamId),
                eq(e.latestStatus, "queued_quota"),
                isNull(e.sentAt),
                inArray(e.parkReason, ["review", "fuse", ...OPERATOR_PARK_REASONS]),
              ),
            )
            .returning({ id: e.id });
    if (!ABUSE_SUSPENSIONS.includes(input.reason))
      return { activity: [], canceled: canceled.length };
    // Marked here, not left to the hourly sweep: a member who leaves or is
    // deleted before it runs keeps the longer retention.
    const m = schema.teamMembers;
    await tx
      .update(schema.accountSignups)
      .set({ abuseSuspended: true })
      .where(
        inArray(
          schema.accountSignups.userId,
          tx.select({ userId: m.userId }).from(m).where(eq(m.teamId, input.teamId)),
        ),
      );
    return {
      activity:
        before?.reason && ABUSE_SUSPENSIONS.includes(before.reason)
          ? []
          : await unsubscribeSuspendedMembers(tx as unknown as Db, input.teamId),
      canceled: canceled.length,
    };
  });
  if (!timeline) return false;
  await recordContactActivity(db, timeline.activity);
  if (timeline.canceled > 0) {
    await recordAudit(db, {
      teamId: input.teamId,
      actor: "system",
      action: "screening.canceled",
      target: { type: "team", id: input.teamId },
      metadata: { emails: timeline.canceled, reason: input.reason },
    });
  }
  return true;
}

/**
 * The review hold for Free teams whose mail drew a complaint while their
 * region's breaker trips on complaints: a review suspension unless one
 * already stands, a complaints flag the release clears, and an audit row
 * with nothing in it, since the team reads its own audit. A team an
 * operator reinstated is held again only for a complaint that arrived after.
 * team_monitor.held_at stays as it is: stamped, the content monitor would
 * never hold the team itself. The caller syncs the tenant and tells the
 * operator. Returns the teams held.
 */
export async function holdComplaintTeams(
  db: Db,
  teams: readonly { teamId: string; lastComplaintAt: Date | null }[],
  now: Date = new Date(),
): Promise<string[]> {
  const a = schema.auditLog;
  const held: string[] = [];
  for (const team of teams) {
    const [reinstated] = await db
      .select({ at: sql<Date | null>`max(${a.createdAt})`.mapWith(a.createdAt) })
      .from(a)
      .where(and(eq(a.teamId, team.teamId), eq(a.action, "team.reinstated")));
    if (reinstated?.at && !(team.lastComplaintAt && team.lastComplaintAt > reinstated.at)) {
      continue;
    }
    const holding = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const suspended = await suspendTeam(txDb, {
        teamId: team.teamId,
        reason: "review",
        now,
        ifNotSuspended: true,
      });
      if (!suspended) return false;
      await txDb
        .insert(schema.teamFlags)
        .values({
          teamId: team.teamId,
          reason: "complaints",
          detail: { metric: "complaint", suspension: true },
          openedAt: now,
        })
        .onConflictDoNothing();
      return true;
    });
    if (!holding) continue;
    await recordAudit(db, {
      teamId: team.teamId,
      actor: "system",
      action: "team.held_for_review",
      target: { type: "team", id: team.teamId },
    });
    held.push(team.teamId);
  }
  return held;
}

/**
 * What a refused API or SMTP send says while the team is suspended. A review
 * hold reads as a neutral pause: the team may be innocent, and a phisher
 * learns nothing about what was judged.
 */
export function suspendedSendRefusal(reason: SuspensionReason): {
  code: "team_suspended" | "sending_paused";
  message: string;
} {
  return reason === "review"
    ? {
        code: "sending_paused",
        message:
          "Sending is paused pending review. Sends are refused until the review is complete.",
      }
    : {
        code: "team_suspended",
        message:
          "This team is suspended by the instance operator. Sending is disabled until it is reinstated.",
      };
}

/** Why a team may not take new mail right now. */
export type SendRefusal =
  | { reason: "team_suspended"; suspension: SuspensionReason }
  /** `pause`: the rate that crossed the pause line, or "ses" when SES itself stopped the team. */
  | { reason: "sending_paused"; pause: DeliverabilityReason | "ses" };

/**
 * The team-level admission every accept path applies (acceptEmail, and
 * broadcast initiation beside its broadcast-only holds): an operator
 * suspension, then SES's own pause of the team, then the deliverability
 * pause, a trailing rate at SES's own review line ("warning" never blocks).
 * Null when the team may send.
 */
export async function sendRefusal(db: Db, teamId: string): Promise<SendRefusal | null> {
  const suspended = (await fetchTeamStanding(db, teamId))?.suspended;
  if (suspended) return { reason: "team_suspended", suspension: suspended.reason };
  if ((await sesTenantPauses(db, teamId)).length > 0) {
    return { reason: "sending_paused", pause: "ses" };
  }
  const health = await fetchDeliverabilityHealth(db, teamId);
  const pause = health.reasons.find((r) => r.tier === "paused");
  return pause ? { reason: "sending_paused", pause } : null;
}

/**
 * The refusal as the API and the SMTP relay word it (a review hold as a
 * neutral pause, see suspendedSendRefusal); the dashboard words it from its
 * catalogs.
 */
export function sendRefusalError(refusal: SendRefusal): {
  code: "team_suspended" | "sending_paused";
  message: string;
} {
  if (refusal.reason === "team_suspended") return suspendedSendRefusal(refusal.suspension);
  if (refusal.pause === "ses") {
    return {
      code: "sending_paused",
      message:
        "Sending is paused: Amazon SES has stopped this team's mail. Email already accepted waits and goes out once SES resumes it.",
    };
  }
  const { metric, rate, windowDays, limit } = refusal.pause;
  const [what, over] =
    metric === "bounce" ? ["hard bounce", "over"] : ["complaint", "on mail sent over"];
  return {
    code: "sending_paused",
    message: `Sending is paused: your ${what} rate of ${(rate * 100).toFixed(2)}% ${over} the last ${windowDays} days is at or above the ${(limit * 100).toFixed(2)}% limit. Lower it before sending again.`,
  };
}

/**
 * Whether SES's own pause of the team, or the deliverability pause, holds
 * mail the team already has waiting, at send time and in the drain: what was accepted before the team crossed
 * the line (a schedule can sit 30 days) must not reach SES while it is past
 * it. SES refuses every send of a team it paused, so that hold has no
 * exemption here. Account mail must go out whatever the rates: the instance's own
 * (system) team is exempt here, and callers pass any row carrying
 * SYSTEM_MAIL_TAG, whatever its team, without asking.
 */
export async function deliverabilityHold(db: Db, teamId: string): Promise<boolean> {
  if ((await sesTenantPauses(db, teamId)).length > 0) return true;
  const [team] = await db
    .select({ plan: schema.teams.plan })
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  if (!team || team.plan === "system") return false;
  return (await fetchDeliverabilityHealth(db, teamId)).status === "paused";
}
