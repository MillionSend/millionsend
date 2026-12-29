import { receivingEnabled } from "@millionsend/config";
import {
  CHECKS,
  computeAccountScore,
  contentFactorImpact,
  DAY_MS,
  fetchAccountScore,
  fetchAccountScoreInput,
  fetchContentFactors,
  fetchDeliverabilityHealth,
  isTeamSuspended,
  MIN_OUTCOME_SENDS,
  PAUSE_COMPLAINT_RATE,
  type QuarantineReason,
  sesTenantPauses,
  utcDay,
  WARN_BOUNCE_RATE,
  WARN_COMPLAINT_RATE,
} from "@millionsend/core";
import { counterComplaintSent } from "@millionsend/core/deliverability";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { canonicalTimeZone } from "@/lib/time-zone";
import { router, teamProcedure } from "../trpc";

const COUNTS = {
  accepted: 0,
  sent: 0,
  delivered: 0,
  bounced: 0,
  hardBounced: 0,
  complained: 0,
  opened: 0,
  clicked: 0,
  prefetched: 0,
  received: 0,
};
type Counts = typeof COUNTS;

/** The calendar date an instant falls on in `tz`, as YYYY-MM-DD. */
function localDay(at: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

const windowInput = z
  .object({
    days: z.number().int().min(1).max(30).default(15),
    tz: z
      .string()
      .default("UTC")
      .transform((tz, ctx) => {
        const canonical = canonicalTimeZone(tz);
        if (canonical === null) ctx.addIssue({ code: "custom", message: "unknown timezone" });
        return canonical ?? z.NEVER;
      }),
  })
  .optional();

/** The days a window covers: the viewer's calendar days, and as many UTC days for the daily tables. */
function windowDays(input: z.output<typeof windowInput>) {
  const count = input?.days ?? 15;
  const tz = input?.tz ?? "UTC";
  const now = Date.now();
  const today = localDay(now, tz);
  // Calendar days of the window, stepped as dates from the viewer's today
  // (Date.parse of YYYY-MM-DD is UTC midnight, so this is pure calendar
  // arithmetic): stepping 24h instants would skip a 23-hour DST day and
  // list a 25-hour one twice.
  const dayList = Array.from({ length: count }, (_, i) =>
    utcDay(Date.parse(today) - (count - 1 - i) * DAY_MS),
  );
  const utcToday = utcDay(now);
  const utcDayList = Array.from({ length: count }, (_, i) =>
    utcDay(now - (count - 1 - i) * DAY_MS),
  );
  // The first local day's midnight, as an instant.
  const rangeStart = sql`(${dayList[0] ?? today}::text::date::timestamp at time zone ${tz}::text)`;
  return {
    tz,
    today,
    dayList,
    rangeStart,
    // The first UTC day the local range touches: daily rows summed from it run
    // a few hours past the range at most, and never miss a part of it.
    rangeStartUtcDay: sql`(${rangeStart} at time zone 'UTC')::date`,
    utcToday,
    utcDayList,
    utcFirstDay: utcDayList[0] ?? utcToday,
  };
}

/** What the team ever sent, had delivered and received. */
export async function fetchAllTimeCounts(db: Db, teamId: string) {
  const c = schema.usageCounters;
  // ::bigint — the all-time sum of int columns overflows int4 for large
  // senders. The driver returns bigint as a string; Number() below is
  // exact up to 2^53.
  const [row] = await db
    .select({
      sent: sql<string>`coalesce(sum(${c.sent}), 0)::bigint`,
      delivered: sql<string>`coalesce(sum(${c.delivered}), 0)::bigint`,
      received: sql<string>`coalesce(sum(${c.received}), 0)::bigint`,
    })
    .from(c)
    .where(eq(c.teamId, teamId));
  return {
    allTimeSent: Number(row?.sent ?? 0),
    allTimeDelivered: Number(row?.delivered ?? 0),
    // An instance that stopped taking mail has no inbox pages for the Received tab to link to.
    allTimeReceived: receivingEnabled() ? Number(row?.received ?? 0) : 0,
  };
}

export const metricsRouter = router({
  /**
   * One row per calendar day of the viewer's timezone, summed from the hourly
   * counters: two teammates in different zones each see their own days from
   * the same rows, and "today" is the viewer's today. Quota and the
   * guardrails keep their UTC days; only this chart follows the viewer.
   */
  window: teamProcedure.input(windowInput).query(async ({ ctx, input }) => {
    const { tz, today, dayList, rangeStart, rangeStartUtcDay, utcToday, utcDayList, utcFirstDay } =
      windowDays(input);
    const h = schema.usageCountersHourly;
    const c = schema.usageCounters;
    // Grouped by position: the same expression bound twice would carry two
    // parameter numbers and read as two different expressions.
    const localDate = sql`((${h.hour} at time zone ${tz}::text)::date)::text`;
    const [rows, allTime, complaintRows, [lifted]] = await Promise.all([
      ctx.db
        .select({
          day: sql<string>`${localDate}`,
          accepted: sql<number>`sum(${h.accepted})::int`,
          sent: sql<number>`sum(${h.sent})::int`,
          delivered: sql<number>`sum(${h.delivered})::int`,
          bounced: sql<number>`sum(${h.bounced})::int`,
          hardBounced: sql<number>`sum(${h.hardBounced})::int`,
          complained: sql<number>`sum(${h.complained})::int`,
          opened: sql<number>`sum(${h.opened})::int`,
          clicked: sql<number>`sum(${h.clicked})::int`,
          prefetched: sql<number>`sum(${h.prefetched})::int`,
          received: sql<number>`sum(${h.received})::int`,
        })
        .from(h)
        .where(and(eq(h.teamId, ctx.teamId), gte(h.hour, rangeStart)))
        .groupBy(sql`1`)
        .orderBy(sql`1`),
      fetchAllTimeCounts(ctx.db, ctx.teamId),
      // The complaint card divides by the sends that could draw a
      // complaint, as the guardrail does, and only the daily table counts
      // them: its days are UTC days.
      ctx.db
        .select({
          day: c.day,
          sent: c.sent,
          complaintSent: sql<number>`(${counterComplaintSent})::int`,
          complained: c.complained,
        })
        .from(c)
        .where(and(eq(c.teamId, ctx.teamId), gte(c.day, utcFirstDay))),
      // ponytail: the totals sum hourly rows into the viewer's local days,
      // but a lift's snapshot lives on the daily (UTC) rows only, so this
      // sums every UTC day the local range touches and can run a few hours
      // past its edges; an hourly snapshot column would match exactly.
      ctx.db
        .select({ hardBounced: sql<number>`coalesce(sum(${c.excludedHardBounced}), 0)::int` })
        .from(c)
        .where(and(eq(c.teamId, ctx.teamId), gte(c.day, rangeStartUtcDay))),
    ]);

    // Zero-fill so the chart always renders one bar per calendar day.
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const days = dayList.map((day) => byDay.get(day) ?? { day, ...COUNTS });

    const totals = days.reduce<Counts>(
      (acc, d) => ({
        accepted: acc.accepted + d.accepted,
        sent: acc.sent + d.sent,
        delivered: acc.delivered + d.delivered,
        bounced: acc.bounced + d.bounced,
        hardBounced: acc.hardBounced + d.hardBounced,
        complained: acc.complained + d.complained,
        opened: acc.opened + d.opened,
        clicked: acc.clicked + d.clicked,
        prefetched: acc.prefetched + d.prefetched,
        received: acc.received + d.received,
      }),
      { ...COUNTS },
    );

    const complaintsByDay = new Map(complaintRows.map((r) => [r.day, r]));
    const sum = (key: "sent" | "complaintSent" | "complained") =>
      complaintRows.reduce((acc, r) => acc + r[key], 0);

    // The window always ends on the viewer's current day, which is still
    // being counted: charts draw it as in progress.
    return {
      days,
      totals,
      ...allTime,
      // Hard bounces pause lifts left out of the guardrail; totals keep them.
      liftedHardBounced: lifted?.hardBounced ?? 0,
      today,
      complaints: {
        days: utcDayList.map((day) => ({
          day,
          complaintSent: complaintsByDay.get(day)?.complaintSent ?? 0,
          complained: complaintsByDay.get(day)?.complained ?? 0,
        })),
        sent: sum("sent"),
        complaintSent: sum("complaintSent"),
        complained: sum("complained"),
        today: utcToday,
      },
    };
  }),

  /**
   * What the Received tab reads beside `window`: mail held for review and the
   * inboxes that took the most. An email counts once however many times it
   * was held (a later screening writes a second row with its own reason): on
   * the day it was first held, with its newest reason.
   */
  received: teamProcedure.input(windowInput).query(async ({ ctx, input }) => {
    const { tz, rangeStart, rangeStartUtcDay } = windowDays(input);
    const a = schema.inboxActivity;
    const m = schema.receivedEmailInboxes;
    const i = schema.inboxes;
    const u = schema.inboxUsageDaily;
    const heldRow = sql`filter (where ${a.action} = 'email.quarantined')`;
    // The membership keeps the time of its first hold, so mail held before the
    // window and again in it is left out without reading the older rows.
    const firstHeld = sql`min(coalesce(${m.quarantinedAt}, ${a.createdAt})) ${heldRow}`;
    const held = ctx.db
      .select({
        day: sql<string>`((${firstHeld} at time zone ${tz}::text)::date)::text`.as("day"),
        // As in the quarantine list, unscreened covers a row written without a reason.
        reason:
          sql<QuarantineReason>`coalesce((array_agg(${a.decision}->'reasons'->>0 order by ${a.createdAt} desc, ${a.id}) ${heldRow})[1], 'unscreened')`.as(
            "reason",
          ),
        // A later screening that clears held mail delivers it with no email.released row.
        released:
          sql<boolean>`bool_or(${a.action} = 'email.released' or ${m.deliveredAt} is not null)`.as(
            "released",
          ),
      })
      .from(a)
      .leftJoin(m, and(eq(m.receivedEmailId, a.emailId), eq(m.inboxId, a.inboxId)))
      .where(
        and(
          eq(a.teamId, ctx.teamId),
          inArray(a.action, ["email.quarantined", "email.released"]),
          gte(a.createdAt, rangeStart),
        ),
      )
      .groupBy(a.emailId)
      .having(gte(firstHeld, rangeStart))
      .as("held");
    const inboxReceived = sql<number>`sum(${u.received})::int`;
    const [heldRows, topInboxes, agentInboxes] = await Promise.all([
      ctx.db
        .select({
          day: held.day,
          reason: held.reason,
          count: sql<number>`count(*)::int`,
          released: sql<number>`(count(*) filter (where ${held.released}))::int`,
        })
        .from(held)
        .groupBy(held.day, held.reason)
        .orderBy(held.reason),
      ctx.db
        .select({ id: i.id, address: i.emailAddress, received: inboxReceived })
        .from(u)
        .innerJoin(i, eq(i.id, u.inboxId))
        .where(and(eq(i.teamId, ctx.teamId), gte(u.day, rangeStartUtcDay), gt(u.received, 0)))
        .groupBy(i.id)
        .orderBy(desc(inboxReceived), i.emailAddress)
        .limit(5),
      ctx.db
        .select({ id: i.id })
        .from(i)
        .where(and(eq(i.teamId, ctx.teamId), eq(i.kind, "agent")))
        .limit(1),
    ]);

    const byDay = new Map<string, number>();
    const byReason = new Map<QuarantineReason, number>();
    let total = 0;
    let released = 0;
    for (const row of heldRows) {
      byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.count);
      byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + row.count);
      total += row.count;
      released += row.released;
    }
    return {
      // Only the days that held mail.
      heldByDay: Object.fromEntries(byDay),
      held: total,
      reasons: [...byReason]
        .map(([reason, count]) => ({ reason, count }))
        .sort((x, y) => y.count - x.count),
      released,
      topInboxes,
      // People's inboxes mark most flagged mail or use Spam instead of holding it.
      heldApplies: agentInboxes.length > 0 || total > 0,
    };
  }),

  /**
   * Current deliverability standing plus the thresholds it was judged against,
   * so the banner and the send guard read one source (never a re-hardcoded
   * rate). Rates come from the same trailing-window usage_counters sum the
   * chart reads.
   */
  health: teamProcedure.query(async ({ ctx }) => {
    const health = await fetchDeliverabilityHealth(ctx.db, ctx.teamId);
    return {
      ...health,
      /** SES itself stopped the team, whatever its rates say. A suspension has its own notice. */
      sesStopped:
        (await sesTenantPauses(ctx.db, ctx.teamId)).length > 0 &&
        !(await isTeamSuspended(ctx.db, ctx.teamId)),
      thresholds: {
        warnBounce: WARN_BOUNCE_RATE,
        warnComplaint: WARN_COMPLAINT_RATE,
        pauseBounce: health.pauseBounceRate,
        pauseComplaint: PAUSE_COMPLAINT_RATE,
      },
    };
  }),

  /** Rolling 30-day account score (content + outcome sub-scores). */
  accountScore: teamProcedure.query(({ ctx }) => fetchAccountScore(ctx.db, ctx.teamId)),

  /**
   * The score opened up: the same computation plus every failing check
   * priced by what it costs and what fixing it alone would gain.
   */
  accountScoreDetails: teamProcedure.query(async ({ ctx }) => {
    const [input, factors] = await Promise.all([
      fetchAccountScoreInput(ctx.db, ctx.teamId),
      fetchContentFactors(ctx.db, ctx.teamId),
    ]);
    return {
      ...computeAccountScore(input),
      complaintsJudged: input.complaintSent >= MIN_OUTCOME_SENDS,
      bouncesJudged: input.bounceSent >= MIN_OUTCOME_SENDS,
      checksTotal: CHECKS.length,
      factors: factors.map((factor) => ({
        id: factor.id,
        severity: factor.severity,
        emails: factor.emails,
        recipients: factor.recipients,
        ...contentFactorImpact(input, factor),
      })),
    };
  }),
});
