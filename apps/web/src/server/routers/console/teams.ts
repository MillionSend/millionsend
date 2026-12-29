import {
  type BillingStripe,
  cancelAndRefundFraud,
  hasLiveSubscription,
  isLiveKey,
} from "@millionsend/billing";
import { env, isCloudDeployment, sesTenantsEnabled, supportViewEnabled } from "@millionsend/config";
import {
  accountMailPhrase,
  clearSesTenantPause,
  fetchAccountScore,
  fetchDeliverabilityHealth,
  forgetAbuseRecords,
  formatMailPercent,
  freePoolOwner,
  guardrailMetricOf,
  isSilentlySuspended,
  leaveFreePool,
  liftDeliverabilityPause,
  liveSupportViewForTeam,
  monitorFlagLine,
  PAUSE_BOUNCE_RATE,
  PLAN_RUNGS,
  type Plan,
  parentDomain,
  raisesQuota,
  recordPhishingFingerprints,
  recordTenantAudit,
  recordTenantStatus,
  resumeMonitorPause,
  SILENT_SUSPENSIONS,
  SUPPORT_VIEW_REASONS,
  SUPPORT_VIEW_SIGN_IN_MINUTES,
  SUSPENSION_REASONS,
  sesTenantPauses,
  startSupportView,
  suspendTeam,
  syncTenantSendingStatus,
  type TenantStatusOutcome,
  teamQuota,
} from "@millionsend/core";
import { schema } from "@millionsend/db";
import {
  createSesv2Client,
  type SesTenantClient,
  setTenantSendingStatus,
  tenantStop,
} from "@millionsend/ses";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, ilike, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { formatMoneyTotals } from "@/lib/format";
import { escapeLike } from "@/lib/sql";
import { getStripe } from "../../billing";
import { judgeStatus, monitorSettingsNow } from "../../console/monitor";
import {
  consoleCodeVerifiedUntil,
  consoleStepUp,
  sendConsoleCode,
  signedInRecently,
} from "../../console-code";
import { FINGERPRINT_SOURCES } from "../../linkage";
import { getQueue } from "../../queue";
import { operatorProcedure, router } from "../../trpc";
import {
  auditOperator,
  kickCron,
  kickQuotaDrain,
  loadTeam,
  mailTeamOwners,
  type OperatorCtx,
} from "./shared";

const SORT_KEYS = [
  "name",
  "type",
  "domains",
  "contacts",
  "sent30d",
  "score",
  "guardrail",
  "created",
] as const;
const PAUSE_REASONS = ["complaints", "report", "manual"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const t = schema.teams;
const st = schema.teamStandings;

// Correlated subqueries the list and the detail share; each is an index range on the team id.
const ownerEmail = sql<
  string | null
>`(select u.email from ${schema.teamMembers} m join ${schema.user} u on u.id = m.user_id where m.team_id = ${t}."id" and m.role = 'owner' order by m.created_at limit 1)`;
const memberCount = sql<number>`(select count(*)::int from ${schema.teamMembers} m where m.team_id = ${t}."id")`;
const domainCount = sql<number>`(select count(*)::int from ${schema.domains} d where d.team_id = ${t}."id" and d.status = 'verified')`;
const contactCount = sql<number>`(select count(*)::int from ${schema.contacts} c where c.team_id = ${t}."id")`;
// The team's region is that of its most recently verified domain, the breaker's own convention.
const teamRegion = sql<
  string | null
>`(select d.region from ${schema.domains} d where d.team_id = ${t}."id" order by d.verified_at desc nulls last, d.created_at desc limit 1)`;
const planRank = sql<number>`case ${t.plan}::text when 'free' then 0 when 'starter' then 1 when 'pro' then 2 when 'scale' then 3 else 4 end`;
const guardrailRank = sql<number>`case ${st.guardrail} when 'warning' then 1 when 'paused' then 2 else 0 end`;

const SORT_EXPR: Record<(typeof SORT_KEYS)[number], SQL | AnyPgColumn> = {
  name: t.name,
  type: planRank,
  domains: domainCount,
  contacts: contactCount,
  sent30d: sql`${st.sent30d}`,
  score: sql`${st.scoreTenths}`,
  guardrail: guardrailRank,
  created: t.createdAt,
};

/** The columns every row and the detail carry. */
const ROW = {
  id: t.id,
  name: t.name,
  slug: t.slug,
  logoUrl: t.logoUrl,
  plan: sql<string>`${t.plan}::text`,
  planQuota: t.planQuota,
  ownerEmail,
  members: memberCount,
  domains: domainCount,
  contacts: contactCount,
  region: teamRegion,
  createdAt: t.createdAt,
  suspendedAt: t.suspendedAt,
  suspensionReason: t.suspensionReason,
  suspensionNote: t.suspensionNote,
  broadcastsPausedByOperatorAt: t.broadcastsPausedByOperatorAt,
  dailySendCeiling: t.dailySendCeiling,
  stripeCustomerId: t.stripeCustomerId,
  stripeSubscriptionId: t.stripeSubscriptionId,
  planStatus: t.planStatus,
  scoreTenths: st.scoreTenths,
  guardrail: st.guardrail,
  guardrailMetric: st.guardrailMetric,
  complaintRate7d: st.complaintRate7d,
  hardBounceRate7d: st.hardBounceRate7d,
  sent30d: st.sent30d,
  standingAt: st.computedAt,
};

/** Search by anything an operator has in hand: names, ids, member and owner emails, domains, Stripe ids. */
function searchWhere(q: string): SQL | undefined {
  const like = `%${escapeLike(q)}%`;
  return or(
    ilike(t.name, like),
    ilike(t.slug, like),
    UUID.test(q) ? eq(t.id, q) : undefined,
    eq(t.stripeCustomerId, q),
    eq(t.stripeSubscriptionId, q),
    sql`exists (select 1 from ${schema.teamMembers} m join ${schema.user} u on u.id = m.user_id where m.team_id = ${t}."id" and u.email ilike ${like})`,
    sql`exists (select 1 from ${schema.domains} d where d.team_id = ${t}."id" and (d.name ilike ${like} or (d.receiving_subdomains and d.name = ${parentDomain(q.toLowerCase())})))`,
  );
}

const planValues = schema.planEnum.enumValues as readonly string[];

/** The rungs an operator may put a team on: every plan rung, plus system when the enum carries it. */
export function operatorRungs(): { plan: string; planQuota: number | null; key: string }[] {
  const rungs = PLAN_RUNGS.map((r) => ({
    plan: r.plan,
    planQuota: r.period === "month" ? r.included : null,
    key: r.key,
  }));
  return planValues.includes("system")
    ? [...rungs, { plan: "system", planQuota: null, key: "system" }]
    : rungs;
}

/** What a pause or suspension mail says in the reason slot: the phrase, then the operator's note. */
function reasonText(
  locale: Parameters<typeof accountMailPhrase>[0]["locale"],
  kind: "team.broadcasts_paused" | "team.suspended",
  reason: string,
  note: string | undefined,
): string {
  const phrase = accountMailPhrase({ locale, kind, key: reason });
  return note
    ? `${phrase} ${accountMailPhrase({ locale, kind, key: "note", values: { note } })}`
    : phrase;
}

/** SES and Stripe access for a suspension; tests swap them with setConsoleTeamsDeps. */
export interface ConsoleTeamsDeps {
  tenantClient(region: string): SesTenantClient;
  /** Hands an update that failed, or left a pause behind, to the worker's tenant.status job. */
  retryTenantStatus(teamId: string): Promise<void>;
  stripe(): BillingStripe;
}

const defaultDeps: ConsoleTeamsDeps = {
  tenantClient: (region) =>
    createSesv2Client({
      region,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    }),
  retryTenantStatus: async (teamId) => {
    await (await getQueue()).send("tenant.status", { teamId }, { dedupeKey: teamId });
  },
  stripe: getStripe,
};

let deps = defaultDeps;

/** Tests: swap the SES client, the retry hand-off or Stripe instead of stubbing their SDKs. */
export function setConsoleTeamsDeps(next: Partial<ConsoleTeamsDeps> | null): void {
  deps = { ...defaultDeps, ...next };
}

/**
 * Brings the team's SES tenant in line with the standing just written. An
 * AWS failure never fails the action: it is audited, handed to the worker's
 * retry and returned for the console to show. Null without tenants.
 */
async function syncTenant(ctx: OperatorCtx, teamId: string): Promise<TenantStatusOutcome | null> {
  if (!sesTenantsEnabled()) return null;
  const outcome = await syncTenantSendingStatus(ctx.db, {
    teamId,
    setStatus: (region, status) =>
      setTenantSendingStatus(deps.tenantClient(region), { tenantName: teamId, status }),
  });
  if (!outcome) return null;
  // A pause not reported yet: a send refused before ENABLED landed, which the
  // job forgets, or SES's own stop found just now, which it reports.
  const unsettled =
    outcome.status === "ENABLED" &&
    (await sesTenantPauses(ctx.db, teamId)).some((p) => p.stoppedBy !== "ses");
  if (outcome.failed.length > 0 || unsettled) await deps.retryTenantStatus(teamId);
  await recordTenantStatus(ctx.db, { teamId, actor: { userId: ctx.operator.id }, outcome });
  return outcome;
}

/**
 * Cancels the team's subscription and refunds its last 120 days as fraud,
 * once the suspension is saved. A Stripe failure never fails the action: it
 * is audited and returned for the console to show, and the operator finishes
 * in the Stripe dashboard. The audit row is the operator's alone, as the
 * tenant's is: a phishing suspension is silent.
 */
async function refundFraud(ctx: OperatorCtx, team: { id: string; name: string }) {
  const outcome = await cancelAndRefundFraud({ db: ctx.db, stripe: deps.stripe() }, team.id);
  await auditOperator(ctx, {
    teamId: null,
    action: outcome.failed ? "team.fraud_refund_failed" : "team.fraud_refunded",
    target: { type: "team", id: team.id },
    metadata: {
      team: team.name,
      subscription: outcome.canceled,
      refunded: outcome.refunds.length,
      amount: formatMoneyTotals(outcome.refunds, "en") || null,
      charges: outcome.refunds.map((r) => r.charge).join(", ") || null,
      failed: outcome.failed,
    },
  });
  return outcome;
}

export const consoleTeamsRouter = router({
  list: operatorProcedure
    .input(
      z.object({
        search: z.string().trim().max(200).optional(),
        type: z.string().max(32).optional(),
        region: z.string().max(32).optional(),
        guardrail: z.enum(["ok", "warning", "paused"]).optional(),
        sort: z.enum(SORT_KEYS).default("sent30d"),
        dir: z.enum(["asc", "desc"]).default("desc"),
        limit: z.number().int().min(1).max(100).default(25),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const filters: (SQL | undefined)[] = [];
      if (input.search) filters.push(searchWhere(input.search));
      if (input.type) filters.push(sql`${t.plan}::text = ${input.type}`);
      if (input.region) filters.push(sql`${teamRegion} = ${input.region}`);
      if (input.guardrail) {
        filters.push(
          input.guardrail === "ok"
            ? or(eq(st.guardrail, "ok"), isNull(st.guardrail))
            : eq(st.guardrail, input.guardrail),
        );
      }
      const where = filters.length > 0 ? and(...filters) : undefined;
      const expr = SORT_EXPR[input.sort];
      const order =
        input.dir === "asc" ? sql`${expr} asc nulls last` : sql`${expr} desc nulls last`;
      const [rows, [count]] = await Promise.all([
        ctx.db
          .select(ROW)
          .from(t)
          .leftJoin(st, eq(st.teamId, t.id))
          .where(where)
          .orderBy(order, asc(t.id))
          .limit(input.limit + 1)
          .offset(input.offset),
        ctx.db
          .select({ total: sql<number>`count(*)::int` })
          .from(t)
          .leftJoin(st, eq(st.teamId, t.id))
          .where(where),
      ]);
      return {
        items: rows.slice(0, input.limit),
        total: count?.total ?? 0,
        nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
        rungs: operatorRungs(),
        supportViewEnabled: supportViewEnabled(),
      };
    }),

  /** One team, the way the console's team dialog and the review page read it: counters live, standing fresh. */
  detail: operatorProcedure.input(z.object({ id: z.uuid() })).query(async ({ ctx, input }) => {
    const [row] = await ctx.db
      .select(ROW)
      .from(t)
      .leftJoin(st, eq(st.teamId, t.id))
      .where(eq(t.id, input.id));
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    const viewEnabled = supportViewEnabled();
    const [owners, health, score, view] = await Promise.all([
      ctx.db
        .select({ email: schema.user.email, name: schema.user.name, role: schema.teamMembers.role })
        .from(schema.teamMembers)
        .innerJoin(schema.user, eq(schema.user.id, schema.teamMembers.userId))
        .where(eq(schema.teamMembers.teamId, input.id))
        .orderBy(asc(schema.teamMembers.createdAt)),
      fetchDeliverabilityHealth(ctx.db, input.id),
      fetchAccountScore(ctx.db, input.id),
      viewEnabled ? liveSupportViewForTeam(ctx.db, input.id) : null,
    ]);
    return {
      ...row,
      stripeSubscriptionUrl: row.stripeSubscriptionId
        ? `https://dashboard.stripe.com/${isLiveKey(env.STRIPE_SECRET_KEY ?? "") ? "" : "test/"}subscriptions/${row.stripeSubscriptionId}`
        : null,
      members: owners,
      guardrail: health.status,
      guardrailMetric: guardrailMetricOf(health),
      scoreTenths: score.scoreTenths,
      complaintRate7d: health.complaintRate,
      hardBounceRate7d: health.bounceRate,
      sent7d: health.sent,
      cloud: isCloudDeployment(),
      rungs: operatorRungs(),
      supportViewEnabled: viewEnabled,
      supportView: view ? { operatorEmail: view.operator.email, expiresAt: view.expiresAt } : null,
    };
  }),

  /**
   * The plan a live Stripe subscription bills the team for, which Suspend
   * offers to cancel and refund; null without one.
   */
  subscription: operatorProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      return team.stripeSubscriptionId && hasLiveSubscription(team.planStatus)
        ? { plan: team.plan, planQuota: team.planQuota }
        : null;
    }),

  /**
   * The first step of View as owner: a one-time code to the operator's own
   * address. When it cannot go out, the answer says why and whether the
   * operator's sign-in is recent enough to stand in for it.
   */
  sendSupportViewCode: operatorProcedure.mutation(async ({ ctx }) => {
    if (!supportViewEnabled()) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "support_view_off" });
    }
    const sent = await sendConsoleCode(ctx.db, ctx.operator);
    if (sent.sent) return sent;
    return {
      ...sent,
      signedInRecently: signedInRecently(ctx.session),
      minutes: SUPPORT_VIEW_SIGN_IN_MINUTES,
    };
  }),

  /** Until when a code confirmed on this session lets View as owner start without a new one. */
  supportViewVerified: operatorProcedure.query(async ({ ctx }) => ({
    until: await consoleCodeVerifiedUntil(ctx.db, ctx.session),
  })),

  /**
   * Opens the team's dashboard as its owner sees it, read-only, for 30
   * minutes: a grant on the operator's own session (never a session for the
   * owner), named by a cookie the context re-checks on every request. A view
   * the operator still holds, from a closed tab included, ends first. Nothing
   * reaches the team: no mail, and the start is the instance's audit row,
   * written with the grant.
   */
  startSupportView: operatorProcedure
    .input(
      z.object({
        id: z.uuid(),
        reason: z.enum(SUPPORT_VIEW_REASONS),
        reference: z.string().trim().max(200).optional(),
        note: z.string().trim().max(1000).optional(),
        code: z
          .string()
          .regex(/^\d{6}$/)
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!supportViewEnabled()) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "support_view_off" });
      }
      const team = await loadTeam(ctx.db, input.id);
      const [own] = await ctx.db
        .select({ id: schema.teamMembers.id })
        .from(schema.teamMembers)
        .where(
          and(
            eq(schema.teamMembers.teamId, team.id),
            eq(schema.teamMembers.userId, ctx.operator.id),
          ),
        )
        .limit(1);
      if (own) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "own_team" });
      const reference = input.reference || null;
      // Every view answers a request the customer made, so it names that request.
      if (!reference) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "reference_required" });
      }
      await consoleStepUp(ctx.db, ctx.session, input.code);
      const grant = await startSupportView(ctx.db, {
        teamId: team.id,
        operatorUserId: ctx.operator.id,
        reason: input.reason,
        reference,
        note: input.note || null,
      });
      ctx.setSupportViewCookie?.({ id: grant.id, expiresAt: grant.expiresAt });
      return { grantId: grant.id, expiresAt: grant.expiresAt };
    }),

  /** Write the plan directly; never for a team Stripe manages, and never touching Stripe. */
  changePlan: operatorProcedure
    .input(
      z.object({
        id: z.uuid(),
        plan: z.string().max(32),
        planQuota: z.number().int().positive().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      // A live subscription owns the plan; an ended one (canceled, never
      // completed) leaves the row to the operator.
      if (
        team.stripeSubscriptionId &&
        !["none", "canceled", "incomplete"].includes(team.planStatus)
      ) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "managed_by_stripe" });
      }
      const rung = operatorRungs().find(
        (r) => r.plan === input.plan && r.planQuota === input.planQuota,
      );
      if (!rung) throw new TRPCError({ code: "BAD_REQUEST", message: "unknown_rung" });
      const before = { plan: team.plan as string, planQuota: team.planQuota };
      if (before.plan === rung.plan && before.planQuota === rung.planQuota) return;
      const pool = freePoolOwner(team);
      const leaving = pool && !freePoolOwner({ ...team, plan: rung.plan as Plan }) ? pool : null;
      await ctx.db.transaction(async (tx) => {
        const txDb = tx as unknown as typeof ctx.db;
        if (leaving) await leaveFreePool(txDb, { teamId: team.id, ownerId: leaving });
        await txDb
          .update(t)
          .set({ plan: rung.plan as Plan, planQuota: rung.planQuota })
          .where(eq(t.id, team.id));
      });
      const typeChange = before.plan === "system" || rung.plan === "system";
      await auditOperator(ctx, {
        teamId: team.id,
        action: typeChange ? "team.type_changed" : "billing.plan_changed",
        target: { type: "team", id: team.id },
        metadata: {
          from: before,
          to: { plan: rung.plan, planQuota: rung.planQuota },
          name: team.name,
        },
      });
      const cloud = isCloudDeployment();
      if (
        raisesQuota(
          teamQuota(team, cloud),
          teamQuota({ ...team, plan: rung.plan as Plan, planQuota: rung.planQuota }, cloud),
        )
      ) {
        await kickQuotaDrain();
      }
    }),

  /** The daily ceiling beside the plan, and the broadcast switch. */
  adjustLimits: operatorProcedure
    .input(
      z.object({
        id: z.uuid(),
        dailySendCeiling: z.number().int().min(1).max(100_000_000).nullable(),
        broadcastsPaused: z.boolean(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      const now = new Date();
      const pausedBefore = team.broadcastsPausedByOperatorAt !== null;
      await ctx.db
        .update(t)
        .set({
          dailySendCeiling: input.dailySendCeiling,
          broadcastsPausedByOperatorAt: input.broadcastsPaused
            ? (team.broadcastsPausedByOperatorAt ?? now)
            : null,
        })
        .where(eq(t.id, team.id));
      if (!input.broadcastsPaused) {
        // Lifting the hold lifts the monitor's pause too, as Resume does.
        await ctx.db
          .update(schema.teamMonitor)
          .set({ broadcastsPausedAt: null, broadcastsResumedAt: now })
          .where(
            and(
              eq(schema.teamMonitor.teamId, team.id),
              isNotNull(schema.teamMonitor.broadcastsPausedAt),
            ),
          );
      }
      await auditOperator(ctx, {
        teamId: team.id,
        action: "team.limits_updated",
        target: { type: "team", id: team.id },
        metadata: {
          name: team.name,
          dailySendCeiling: input.dailySendCeiling,
          broadcastsPaused: input.broadcastsPaused,
        },
      });
      if (pausedBefore !== input.broadcastsPaused) {
        await auditOperator(ctx, {
          teamId: team.id,
          action: input.broadcastsPaused ? "team.broadcasts_paused" : "team.broadcasts_resumed",
          target: { type: "team", id: team.id },
          metadata: { name: team.name, reason: "manual" },
        });
        // A suspended team is not told: the notice says transactional mail
        // keeps flowing, which the suspension stops, and phishing stays silent.
        if (input.broadcastsPaused && !team.suspendedAt) {
          await mailTeamOwners(ctx.db, team, "team.broadcasts_paused", "/broadcasts", (locale) => ({
            reason: reasonText(locale, "team.broadcasts_paused", "manual", undefined),
          }));
        }
      }
      const cloud = isCloudDeployment();
      // A lifted ceiling frees parked rows even when the month's capacity
      // reads the same, so the ceiling is compared on its own.
      const lifted =
        (input.dailySendCeiling ?? Number.POSITIVE_INFINITY) >
        (team.dailySendCeiling ?? Number.POSITIVE_INFINITY);
      if (
        lifted ||
        (pausedBefore && !input.broadcastsPaused) ||
        raisesQuota(
          teamQuota(team, cloud),
          teamQuota({ ...team, dailySendCeiling: input.dailySendCeiling }, cloud),
        )
      ) {
        await kickQuotaDrain();
      }
    }),

  pauseBroadcasts: operatorProcedure
    .input(
      z.object({
        id: z.uuid(),
        reason: z.enum(PAUSE_REASONS),
        note: z.string().trim().max(1000).optional(),
        notify: z.boolean().default(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      if (team.broadcastsPausedByOperatorAt) return;
      await ctx.db
        .update(t)
        .set({ broadcastsPausedByOperatorAt: new Date() })
        .where(eq(t.id, team.id));
      // Same rule as adjustLimits: a suspended team is not told.
      const notify = input.notify && !team.suspendedAt;
      await auditOperator(ctx, {
        teamId: team.id,
        action: "team.broadcasts_paused",
        target: { type: "team", id: team.id },
        metadata: {
          name: team.name,
          reason: input.reason,
          note: input.note ?? null,
          notified: notify,
        },
      });
      if (notify) {
        await mailTeamOwners(ctx.db, team, "team.broadcasts_paused", "/broadcasts", (locale) => ({
          reason: reasonText(locale, "team.broadcasts_paused", input.reason, input.note),
        }));
      }
    }),

  resumeBroadcasts: operatorProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      if (!team.broadcastsPausedByOperatorAt) return;
      await ctx.db.update(t).set({ broadcastsPausedByOperatorAt: null }).where(eq(t.id, team.id));
      // The monitor's pause rides on the same hold; lifting one lifts both.
      await ctx.db
        .update(schema.teamMonitor)
        .set({ broadcastsPausedAt: null, broadcastsResumedAt: new Date() })
        .where(
          and(
            eq(schema.teamMonitor.teamId, team.id),
            isNotNull(schema.teamMonitor.broadcastsPausedAt),
          ),
        );
      await auditOperator(ctx, {
        teamId: team.id,
        action: "team.broadcasts_resumed",
        target: { type: "team", id: team.id },
        metadata: { name: team.name },
      });
      await kickQuotaDrain();
    }),

  /** A bounce or complaint pause lifted after review; a refusal comes back as its code. */
  liftPause: operatorProcedure
    .input(
      z.object({
        id: z.uuid(),
        reference: z.string().trim().min(1).max(200),
        note: z.string().trim().min(1).max(1000),
        notify: z.boolean().default(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      const lifted = await liftDeliverabilityPause(ctx.db, {
        teamId: team.id,
        operatorUserId: ctx.operator.id,
        reference: input.reference,
        note: input.note,
        notified: input.notify,
        monitorFlagRisk: monitorFlagLine(
          judgeStatus().on ? await monitorSettingsNow(ctx.db) : null,
        ),
      });
      if ("refusal" in lifted) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: lifted.refusal });
      }
      if (input.notify) {
        await mailTeamOwners(ctx.db, team, "team.sending_pause_lifted", "/metrics", (locale) => ({
          limit: formatMailPercent(locale, team.bouncePauseRate ?? PAUSE_BOUNCE_RATE),
          waiting:
            lifted.parked > 0
              ? accountMailPhrase({ locale, kind: "team.sending_pause_lifted", key: "waiting" })
              : "",
        }));
      }
      if (lifted.parked > 0) await kickQuotaDrain();
      // The guardrail flag is the cron's to clear: cleared in the operator's
      // name, it would stay cleared through a new pause.
      await kickCron("safety.flags");
      return { sent: lifted.sent, hardBounces: lifted.hardBounces, complaints: lifted.complaints };
    }),

  /**
   * Every send refused until reinstated, the team's SES tenant disabled too;
   * owners hear about it unless it is phishing. `refund` also cancels the
   * subscription and refunds its last 120 days as fraud.
   */
  suspend: operatorProcedure
    .input(
      z
        .object({
          id: z.uuid(),
          // A review hold comes only from the content monitor, which also stamps held_at.
          reason: z.enum(SUSPENSION_REASONS).exclude(["review"]),
          note: z.string().trim().max(1000).optional(),
          notify: z.boolean().default(true),
          refund: z.boolean().default(false),
        })
        // Nothing was paid on non-payment, so nothing goes back.
        .refine((input) => !(input.refund && input.reason === "non_payment"), {
          message: "refund_non_payment",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      await suspendTeam(ctx.db, { teamId: team.id, reason: input.reason, note: input.note });
      await recordPhishingFingerprints(
        ctx.db,
        { teamId: team.id, reason: input.reason },
        FINGERPRINT_SOURCES,
      );
      const notify = input.notify && !SILENT_SUSPENSIONS.includes(input.reason);
      await auditOperator(ctx, {
        teamId: team.id,
        action: "team.suspended",
        target: { type: "team", id: team.id },
        metadata: {
          name: team.name,
          reason: input.reason,
          note: input.note ?? null,
          notified: notify,
        },
      });
      if (notify) {
        await mailTeamOwners(ctx.db, team, "team.suspended", "/emails", (locale) => ({
          reason: reasonText(locale, "team.suspended", input.reason, input.note),
        }));
      }
      // The trust & safety list is the register of suspended teams, so a
      // suspension without a flag opens a manual one, marked as its own so
      // the reinstatement clears it.
      await ctx.db
        .insert(schema.teamFlags)
        .values({
          teamId: team.id,
          reason: "manual",
          note: input.note ?? null,
          openedBy: ctx.operator.id,
          detail: { suspension: true },
        })
        .onConflictDoNothing();
      const tenant = await syncTenant(ctx, team.id);
      return {
        tenant,
        refund: input.refund && team.stripeCustomerId ? await refundFraud(ctx, team) : null,
      };
    }),

  reinstate: operatorProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      // Read while the team is suspended: a send refused from here on may meet our own hold.
      const stoppedBefore = (await sesTenantPauses(ctx.db, team.id)).filter(
        (p) => p.stoppedBy !== "ours",
      );
      await ctx.db
        .update(t)
        .set({ suspendedAt: null, suspensionReason: null, suspensionNote: null })
        .where(eq(t.id, team.id));
      await forgetAbuseRecords(ctx.db, team.id);
      // The flag the suspension opened goes with it; any other stays open.
      const f = schema.teamFlags;
      const [flag] = await ctx.db
        .update(f)
        .set({ status: "cleared", clearedAt: new Date(), clearedBy: ctx.operator.id })
        .where(
          and(
            eq(f.teamId, team.id),
            eq(f.status, "open"),
            sql`${f.detail} @> '{"suspension": true}'::jsonb`,
          ),
        )
        .returning({ id: f.id, reason: f.reason });
      if (flag) {
        await auditOperator(ctx, {
          teamId: team.id,
          action: "console.flag_cleared",
          target: { type: "team_flag", id: flag.id },
          metadata: { reason: flag.reason },
        });
      }
      await auditOperator(ctx, {
        teamId: team.id,
        action: "team.reinstated",
        target: { type: "team", id: team.id },
        metadata: { name: team.name, reason: team.suspensionReason },
      });
      if (team.suspensionReason === "review") {
        // Releasing a hold clears the monitor flag it kept open, in the
        // operator's name, which the safety cron does not reopen while the
        // same trigger holds; left open, it would keep a released team flagged.
        const tf = schema.teamFlags;
        const [holdFlag] = await ctx.db
          .update(tf)
          .set({ status: "cleared", clearedAt: new Date(), clearedBy: ctx.operator.id })
          .where(
            and(
              eq(tf.teamId, team.id),
              eq(tf.status, "open"),
              eq(tf.reason, "monitor"),
              isNull(tf.openedBy),
            ),
          )
          .returning({ id: tf.id });
        if (holdFlag) {
          // An instance row: the team's own audit never lists its flags.
          await auditOperator(ctx, {
            teamId: null,
            action: "console.flag_cleared",
            target: { type: "team", id: team.id },
            metadata: { team: team.name, flagId: holdFlag.id, reason: "monitor" },
          });
        }
        // A broadcast pause the monitor applied before the hold goes with it,
        // as the review page's Resume lifts it; an operator's own pause stays.
        await resumeMonitorPause(ctx.db, { teamId: team.id, actor: { userId: ctx.operator.id } });
      }
      // Before the drain: SES refuses a disabled tenant's sends.
      const tenant = await syncTenant(ctx, team.id);
      // The sync finds a stop SES made while the team was suspended.
      const sesStopped = [
        ...new Set([...stoppedBefore.map((p) => p.region), ...(tenant?.held ?? [])]),
      ].sort();
      if (team.suspendedAt && !isSilentlySuspended(team)) {
        const kind = "team.reinstated";
        const key = sesStopped.length > 0 ? "ses.stopped" : "resumed";
        await mailTeamOwners(ctx.db, team, kind, "/emails", (locale) => ({
          sending: accountMailPhrase({ locale, kind, key }),
        }));
      }
      await kickQuotaDrain();
      return { tenant, sesStopped };
    }),

  /**
   * Lifts SES's own pause of the team in every region it stopped it in.
   * SES keeps a tenant that AWS Trust & Safety stopped DISABLED while still
   * accepting the update, so the status is read back: those regions come
   * back as `held`, and the worker's recheck clears them once AWS lets go.
   */
  resumeSes: operatorProcedure
    .input(z.object({ id: z.uuid(), reason: z.string().trim().min(1).max(500) }))
    .mutation(async ({ ctx, input }) => {
      const team = await loadTeam(ctx.db, input.id);
      if (team.suspendedAt) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "This team is suspended: reinstate it first.",
        });
      }
      const resumed: string[] = [];
      const held: string[] = [];
      const failed: string[] = [];
      const pauses = await sesTenantPauses(ctx.db, team.id);
      // The worker's recheck got there first.
      if (pauses.length === 0) return { resumed, held, failed };
      for (const { region } of pauses) {
        const client = deps.tenantClient(region);
        try {
          await setTenantSendingStatus(client, { tenantName: team.id, status: "REINSTATED" });
          // Unreadable counts as resumed: SES took the change, and a refusal would record it again.
          if (!(await tenantStop(client, { tenantName: team.id }).catch(() => null))) {
            await clearSesTenantPause(ctx.db, { teamId: team.id, region });
            resumed.push(region);
          } else held.push(region);
        } catch (error) {
          console.warn(`ses tenant: resume failed for team ${team.id} in ${region}`, error);
          // The name only: an AWS message carries ARNs and the account id.
          failed.push(`${region} (${(error as { name?: string } | null)?.name ?? "Error"})`);
        }
      }
      await recordTenantAudit(ctx.db, {
        teamId: team.id,
        actor: { userId: ctx.operator.id },
        action: resumed.length > 0 ? "team.ses_tenant_resumed" : "team.ses_tenant_update_failed",
        metadata: {
          status: "REINSTATED",
          regions: resumed.join(", "),
          ...(held.length > 0 ? { held: held.join(", ") } : {}),
          ...(failed.length > 0 ? { failed: failed.join(", ") } : {}),
          reason: input.reason,
        },
      });
      if (resumed.length > 0) await kickQuotaDrain();
      return { resumed, held, failed };
    }),
});
