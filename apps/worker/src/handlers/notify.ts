import { accountEmailFrom } from "@millionsend/config";
import {
  type AccountMailKind,
  accountLocale,
  accountMailPhrase,
  BROADCASTS_DOCS_URL,
  buildAccountMail,
  CANCEL_REMINDER_DAYS,
  claimNewAccountAlerts,
  claimNotification,
  clearNotifications,
  DAY_MS,
  type DeliverabilityReason,
  dailyCeiling,
  effectivePlan,
  enqueueTeamWebhookDeliveries,
  fetchDeliverabilityHealth,
  findBroadcastLikeTeams,
  formatMailAge,
  formatMailDate,
  formatMailDateTime,
  formatMailPercent,
  freeCapText,
  freePoolOwner,
  heldByNewDomainLimit,
  limitSpent,
  type MailContent,
  type MailLocale,
  mailCountList,
  mayWarmUp,
  newDomainLimitStatus,
  nextUtcDayStart,
  OVERAGE_HARD_CAP,
  PAUSE_BOUNCE_RATE,
  PAUSE_COMPLAINT_RATE,
  type PlanSnapshot,
  parseAuditActor,
  planCapPhrase,
  planLabel,
  planMove,
  QUOTA_COLUMNS,
  QUOTA_TOLERANCE,
  readDailyUsage,
  resultRows,
  type SystemMailKind,
  teamQuota,
  USE_BROADCASTS_KIND,
  utcDay,
  WARN_BOUNCE_RATE,
  WARN_COMPLAINT_RATE,
  WEBHOOK_BACKLOG_AGE_MS,
  WEBHOOK_BACKLOG_COUNT,
  WEBHOOK_FAILING_STREAK,
  type WebhookEnqueue,
  warmupCap,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { mailOperator, mailOwners as mailTeamOwners, type SystemMailer } from "../system-mail.js";
import { COUNTED_SETTLED_SQL, WEBHOOK_AUTO_DISABLE_AFTER } from "./deliver-webhook.js";

export interface NotifyDeps {
  isCloud: boolean;
  mailer: SystemMailer;
  enqueueWebhook: WebhookEnqueue;
  appBaseUrl?: string | undefined;
  now?: Date;
}

/** Share of the quota (daily limit or monthly included volume) at which owners hear about it. */
export const QUOTA_WARNING_RATIO = 0.8;
/** Audit actions owners hear about; rows older than a day are never read. */
const AUDIT_MAILED = ["api_key.created", "webhook.secret_rotated", "member.joined"] as const;
type AuditMailed = (typeof AUDIT_MAILED)[number];
/**
 * A deliverability episode ends only once the 7-day rates are this far under
 * the warning lines: a sender hovering at the line would otherwise be
 * re-notified on every crossing, one sweep apart.
 */
export const DELIVERABILITY_CLEAR_RATIO = 0.9;

type NotificationType =
  | "quota.warning"
  | "quota.reached"
  | "quota.paused"
  | "deliverability.warning"
  | "deliverability.paused"
  | "webhook.failing"
  | "webhook.auto_disabled"
  | "webhook.backlog";

interface EndpointStanding {
  id: string;
  url: string;
  status: "enabled" | "auto_disabled";
  team_id: string;
  team: string;
  settled: number;
  succeeded: number;
  newest_ok: boolean;
  queued: number;
  oldest_ms: number | null;
}

/**
 * Every live endpoint with the two facts the webhook notifications judge:
 * its last WEBHOOK_FAILING_STREAK counted settled deliveries (off the
 * settled index; see COUNTED_SETTLED_SQL) and its open backlog, counted no
 * further than WEBHOOK_BACKLOG_COUNT + 1 rows down the due index for the
 * mail's figure. One statement for the whole sweep.
 * ponytail: unpaged; page by endpoint id if endpoints ever number in the
 * tens of thousands.
 */
async function endpointStandings(db: Db): Promise<EndpointStanding[]> {
  const d = schema.webhookDeliveries;
  const e = schema.webhookEndpoints;
  const t = schema.teams;
  return resultRows<EndpointStanding>(
    await db.execute(sql`
      select ${e.id} as id, ${e.url} as url, ${e.status} as status,
             ${e.teamId} as team_id, ${t.name} as team,
             recent.settled, recent.succeeded, recent.newest_ok,
             open.queued, open.oldest_ms
      from ${e}
      inner join ${t} on ${t.id} = ${e.teamId}
      cross join lateral (
        select count(*)::int as settled,
               count(*) filter (where r.status = 'success')::int as succeeded,
               coalesce(bool_or(r.status = 'success' and r.rn = 1), false) as newest_ok
        from (
          select ${d.status} as status,
                 row_number() over (order by ${d.createdAt} desc nulls last, ${d.id} desc nulls last) as rn
          from ${d}
          where ${d.endpointId} = ${e.id} and ${COUNTED_SETTLED_SQL}
          order by ${d.createdAt} desc nulls last, ${d.id} desc nulls last
          limit ${WEBHOOK_FAILING_STREAK}
        ) r
      ) recent
      cross join lateral (
        select count(*)::int as queued,
               (extract(epoch from min(q.at)) * 1000)::float8 as oldest_ms
        from (
          select ${d.nextAttemptAt} as at
          from ${d}
          where ${d.endpointId} = ${e.id}
            and ${d.status} in ('pending', 'failed')
            and ${d.nextAttemptAt} is not null
          order by ${d.nextAttemptAt}
          limit ${WEBHOOK_BACKLOG_COUNT + 1}
        ) q
      ) open
      where ${e.status} in ('enabled', 'auto_disabled')
    `),
  );
}

const lineFor = (r: DeliverabilityReason): number =>
  r.tier === "paused"
    ? r.metric === "bounce"
      ? PAUSE_BOUNCE_RATE
      : PAUSE_COMPLAINT_RATE
    : r.metric === "bounce"
      ? WARN_BOUNCE_RATE
      : WARN_COMPLAINT_RATE;

/**
 * The team a Free pool's notices are claimed on: its oldest team still in the
 * pool, the same one on every sweep, so the pool hears each notice once
 * however many of its teams see the line. Null when none is left in it.
 */
async function freePoolClaimTeam(db: Db, ownerId: string, now: Date): Promise<string | null> {
  const t = schema.teams;
  const rows = await db
    .select({
      id: t.id,
      plan: t.plan,
      currentPeriodEnd: t.currentPeriodEnd,
      poolOwnerId: t.poolOwnerId,
    })
    .from(t)
    .where(eq(t.poolOwnerId, ownerId))
    .orderBy(asc(t.createdAt), asc(t.id));
  return rows.find((row) => freePoolOwner(row, now) === ownerId)?.id ?? null;
}

/**
 * Mails a plan move to the team's owners, claimed with the key the Stripe
 * webhook route computes for the same move, so whichever surface notices
 * first (the route, the daily reconcile, the grace sweep) is the one that
 * speaks. True when it did.
 */
export async function reportPlanMove(
  db: Db,
  mailer: SystemMailer,
  base: string,
  team: { id: string; name: string },
  before: PlanSnapshot,
  after: PlanSnapshot,
): Promise<boolean> {
  const move = planMove(before, after);
  if (!move) return false;
  const claimed = await claimNotification(db, {
    teamId: team.id,
    kind: move.kind,
    periodKey: move.periodKey,
  });
  if (!claimed) return false;
  await mailTeamOwners(db, mailer, team.id, move.kind, (locale) =>
    buildAccountMail({
      kind: move.kind,
      locale,
      url: `${base}/settings/billing`,
      values: move.values(locale, team.name),
    }),
  );
  return true;
}

/**
 * One pass over every team's standing: quota (cloud only) and deliverability.
 * Runs on a schedule rather than inline in the send paths so API, SMTP,
 * broadcast fan-out and the midnight drain share one detector; the claim
 * table makes each notification fire once per period or episode no matter
 * how many passes see the same condition. Returns how many went out.
 */
export async function sweepNotifications(db: Db, deps: NotifyDeps): Promise<{ sent: number }> {
  const now = deps.now ?? new Date();
  const base = deps.appBaseUrl ?? "";
  let sent = 0;

  // The claim is already taken, so a failing side effect is logged and
  // skipped rather than retried: at-most-once, and one team's broken mail
  // never stops the sweep for the others.
  const attempt = async (
    teamId: string,
    type: SystemMailKind,
    what: string,
    fn: () => Promise<void>,
  ) => {
    try {
      await fn();
    } catch (err) {
      console.error(`notifications.sweep: ${type} for team ${teamId} failed (${what})`, err);
    }
  };
  const mailOwners = async (
    teamId: string,
    kind: SystemMailKind,
    mail: MailContent | ((locale: MailLocale) => MailContent),
    opts?: { except?: string; also?: { email: string; locale: MailLocale } },
  ) => {
    await mailTeamOwners(
      db,
      deps.mailer,
      teamId,
      kind,
      typeof mail === "function" ? mail : () => mail,
      opts,
    );
    sent += 1;
  };
  const account =
    (kind: AccountMailKind, path: string, values: (locale: MailLocale) => Record<string, string>) =>
    (locale: MailLocale) =>
      buildAccountMail({ kind, locale, url: `${base}${path}`, values: values(locale) });
  const notify = async (
    teamId: string,
    type: Exclude<NotificationType, `webhook.${string}`>,
    data: Record<string, unknown>,
    mail: (locale: MailLocale) => MailContent,
  ) => {
    await attempt(teamId, type, "webhook", () =>
      enqueueTeamWebhookDeliveries(db, {
        teamId,
        type,
        occurredAt: now,
        data,
        enqueue: deps.enqueueWebhook,
      }),
    );
    await mailOwners(teamId, type, mail);
  };
  // A Free pool shares one cap and one record across its teams: its quota and
  // deliverability notices are claimed once, on the pool's claim team, and go
  // to the team that met the line.
  const poolClaimTeams = new Map<string, string>();
  const claimTeam = async (teamId: string, ownerId: string | null): Promise<string> => {
    if (!ownerId) return teamId;
    const known = poolClaimTeams.get(ownerId);
    if (known) return known;
    const found = (await freePoolClaimTeam(db, ownerId, now)) ?? teamId;
    poolClaimTeams.set(ownerId, found);
    return found;
  };

  // Webhook trouble goes out by mail only: the endpoint in trouble is the one
  // that would have received the event.
  const today = utcDay(now.getTime());
  // Backlog and waiting claims are per UTC day and nothing else clears them.
  await db
    .delete(schema.teamNotifications)
    .where(
      and(
        or(
          like(schema.teamNotifications.kind, "webhook.backlog:%"),
          like(schema.teamNotifications.kind, "domain.waiting:%"),
        ),
        lt(schema.teamNotifications.periodKey, today),
      ),
    );
  const webhookClaims = new Set(
    (
      await db
        .select({ teamId: schema.teamNotifications.teamId, kind: schema.teamNotifications.kind })
        .from(schema.teamNotifications)
        .where(
          or(
            like(schema.teamNotifications.kind, "webhook.failing:%"),
            like(schema.teamNotifications.kind, "webhook.auto_disabled:%"),
          ),
        )
    ).map((c) => `${c.teamId}:${c.kind}`),
  );
  const clearIfClaimed = async (teamId: string, kind: string) => {
    if (webhookClaims.has(`${teamId}:${kind}`)) await clearNotifications(db, { teamId, kind });
  };
  for (const e of await endpointStandings(db)) {
    const teamId = e.team_id;
    const path = `/webhooks/${e.id}`;
    const endpoint = { team: e.team, url: e.url };
    const failingKind = `webhook.failing:${e.id}`;
    const disabledKind = `webhook.auto_disabled:${e.id}`;
    if (e.status === "auto_disabled") {
      if (await claimNotification(db, { teamId, kind: disabledKind, periodKey: "episode" })) {
        await mailOwners(
          teamId,
          "webhook.auto_disabled",
          account("webhook.auto_disabled", path, () => ({
            ...endpoint,
            after: String(WEBHOOK_AUTO_DISABLE_AFTER),
          })),
        );
      }
      continue;
    }
    await clearIfClaimed(teamId, disabledKind);
    if (e.newest_ok) await clearIfClaimed(teamId, failingKind);
    if (
      e.settled >= WEBHOOK_FAILING_STREAK &&
      e.succeeded === 0 &&
      (await claimNotification(db, { teamId, kind: failingKind, periodKey: "episode" }))
    ) {
      await mailOwners(
        teamId,
        "webhook.failing",
        account("webhook.failing", path, () => ({
          ...endpoint,
          streak: String(WEBHOOK_FAILING_STREAK),
          disableAfter: String(WEBHOOK_AUTO_DISABLE_AFTER),
        })),
      );
    }
    const oldestAgeMs = e.oldest_ms === null ? 0 : now.getTime() - e.oldest_ms;
    if (
      oldestAgeMs > WEBHOOK_BACKLOG_AGE_MS &&
      (await claimNotification(db, { teamId, kind: `webhook.backlog:${e.id}`, periodKey: today }))
    ) {
      await mailOwners(
        teamId,
        "webhook.backlog",
        account("webhook.backlog", path, (locale) => ({
          ...endpoint,
          // The count stopped one row past the cap: past it the mail says "more than".
          queued:
            e.queued > WEBHOOK_BACKLOG_COUNT
              ? accountMailPhrase({
                  locale,
                  kind: "webhook.backlog",
                  key: "moreThan",
                  values: { n: WEBHOOK_BACKLOG_COUNT.toLocaleString(locale) },
                })
              : e.queued.toLocaleString(locale),
          age: formatMailAge(oldestAgeMs),
        })),
      );
    }
  }

  if (deps.isCloud) {
    const billingPath = "/settings/billing";
    const url = `${base}${billingPath}`;
    // Daily plans: the day's counter against the plan's limit and its ceiling.
    // A monthly plan's daily counter is uncapped and judged below instead.
    const rows = await db
      .select({
        teamId: schema.usageCounters.teamId,
        accepted: schema.usageCounters.accepted,
        name: schema.teams.name,
        ...QUOTA_COLUMNS,
      })
      .from(schema.usageCounters)
      .innerJoin(schema.teams, eq(schema.teams.id, schema.usageCounters.teamId))
      .where(and(eq(schema.usageCounters.day, today), gt(schema.usageCounters.accepted, 0)));
    const judgedPools = new Set<string>();
    for (const row of rows) {
      const quota = teamQuota(row, deps.isCloud, now);
      if (quota.kind !== "day") continue;
      // A Free pool is judged once, on its shared count against its own line.
      const pool = quota.pool;
      if (pool) {
        if (judgedPools.has(pool.ownerId)) continue;
        judgedPools.add(pool.ownerId);
      }
      const used = pool ? await readDailyUsage(db, row.teamId, quota, today) : row.accepted;
      const limit = pool?.limit ?? quota.limit;
      // The ceiling is where reserveDailyQuota starts parking: reaching it
      // means new sends now wait for the reset (or a higher plan).
      const ceiling = Math.min(
        dailyCeiling(limit),
        (pool ? null : quota.dailyCeiling) ?? Number.POSITIVE_INFINITY,
      );
      const kind =
        used >= ceiling
          ? "quota.paused"
          : used >= limit
            ? "quota.reached"
            : used >= Math.ceil(limit * QUOTA_WARNING_RATIO)
              ? "quota.warning"
              : null;
      if (!kind) continue;
      const claimant = await claimTeam(row.teamId, pool?.ownerId ?? null);
      if (!(await claimNotification(db, { teamId: claimant, kind, periodKey: today }))) continue;
      const resetsAt = nextUtcDayStart(now.getTime());
      await notify(
        row.teamId,
        kind,
        {
          used,
          limit,
          ceiling,
          period: "day",
          resets_at: resetsAt.toISOString(),
          dashboard_url: url,
        },
        account(kind, billingPath, (locale) => ({
          team: row.name,
          used: used.toLocaleString(locale),
          limit: limit.toLocaleString(locale),
          headroom: Math.max(0, ceiling - used).toLocaleString(locale),
          tolerance: `${Math.round(QUOTA_TOLERANCE * 100)}%`,
          resetsAt: `${resetsAt.toISOString().slice(11, 16)} UTC`,
          shared: pool ? accountMailPhrase({ locale, kind, key: "shared" }) : "",
        })),
      );
    }
    // Monthly plans: the period's counter against the included volume, once
    // per billing period. No tolerance and no pause: at the volume sends
    // either bill overage or are refused, which the reached mail says.
    const periods = await db
      .select({
        teamId: schema.teams.id,
        name: schema.teams.name,
        ...QUOTA_COLUMNS,
        periodStart: schema.usagePeriods.periodStart,
        accepted: schema.usagePeriods.accepted,
      })
      .from(schema.teams)
      .innerJoin(schema.usagePeriods, eq(schema.usagePeriods.teamId, schema.teams.id))
      .where(
        and(
          isNotNull(schema.teams.planQuota),
          gt(schema.usagePeriods.accepted, 0),
          gte(schema.usagePeriods.periodStart, new Date(now.getTime() - 62 * DAY_MS)),
        ),
      );
    for (const row of periods) {
      const quota = teamQuota(row, deps.isCloud, now);
      // The current period's row may be keyed by the previous period's end
      // (renewal webhook not landed yet) or by a calendar month (no Stripe
      // period); teamQuota names it, older rows are last period's.
      if (quota.kind !== "month" || quota.periodStart.getTime() !== row.periodStart.getTime()) {
        continue;
      }
      const limit = quota.included;
      const kind =
        row.accepted >= limit
          ? "quota.reached"
          : row.accepted >= Math.ceil(limit * QUOTA_WARNING_RATIO)
            ? "quota.warning"
            : null;
      if (!kind) continue;
      const periodKey = quota.periodStart.toISOString();
      if (!(await claimNotification(db, { teamId: row.teamId, kind, periodKey }))) continue;
      const mailKind = kind === "quota.reached" ? "quota.monthly_reached" : "quota.monthly_warning";
      await notify(
        row.teamId,
        kind,
        {
          used: row.accepted,
          limit,
          period: "month",
          overage: quota.overage,
          resets_at: quota.periodEnd.toISOString(),
          dashboard_url: url,
        },
        account(mailKind, billingPath, (locale) => {
          const renewsAt = formatMailDate(locale, quota.periodEnd);
          return {
            team: row.name,
            used: row.accepted.toLocaleString(locale),
            limit: limit.toLocaleString(locale),
            renewsAt,
            advice: accountMailPhrase({
              locale,
              kind: mailKind,
              key: quota.overage ? "overage" : quota.overagePaused ? "overagePaused" : "noOverage",
              values: {
                renewsAt,
                hardCap: String(OVERAGE_HARD_CAP),
                stopAt: (limit * OVERAGE_HARD_CAP).toLocaleString(locale),
              },
            }),
          };
        }),
      );
    }
  }

  const since = utcDay(now.getTime() - 6 * DAY_MS);
  const senders = await db
    .selectDistinct({
      teamId: schema.usageCounters.teamId,
      name: schema.teams.name,
      plan: schema.teams.plan,
      currentPeriodEnd: schema.teams.currentPeriodEnd,
      poolOwnerId: schema.teams.poolOwnerId,
    })
    .from(schema.usageCounters)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.usageCounters.teamId))
    .where(and(gte(schema.usageCounters.day, since), sql`${schema.usageCounters.sent} > 0`));
  // A Free pool has one record, so it is judged once, under its claim team.
  const judged = new Map<string, (typeof senders)[number]>();
  for (const team of senders) {
    const claimant = await claimTeam(team.teamId, freePoolOwner(team, now));
    if (!judged.has(claimant)) judged.set(claimant, team);
  }
  // A team with no sends left in the window has nothing to judge: its episode
  // is over even though the loop below never sees it.
  const observed = new Set(judged.keys());
  const claimants = await db
    .selectDistinct({ teamId: schema.teamNotifications.teamId })
    .from(schema.teamNotifications)
    .where(eq(schema.teamNotifications.kind, "deliverability"));
  for (const { teamId } of claimants) {
    if (!observed.has(teamId)) await clearNotifications(db, { teamId, kind: "deliverability" });
  }
  for (const [claimant, team] of judged) {
    const health = await fetchDeliverabilityHealth(db, team.teamId, { now });
    if (health.status === "ok") {
      if (
        health.bounceRate < DELIVERABILITY_CLEAR_RATIO * WARN_BOUNCE_RATE &&
        health.complaintRate < DELIVERABILITY_CLEAR_RATIO * WARN_COMPLAINT_RATE
      ) {
        await clearNotifications(db, { teamId: claimant, kind: "deliverability" });
      }
      continue;
    }
    const reason = health.reasons.find((r) => r.tier === health.status) ?? health.reasons[0];
    if (!reason) continue;
    const claimed = await claimNotification(db, {
      teamId: claimant,
      kind: "deliverability",
      periodKey: health.status,
    });
    if (!claimed) continue;
    const limit = lineFor(reason);
    const kind = health.status === "paused" ? "deliverability.paused" : "deliverability.warning";
    await notify(
      team.teamId,
      kind,
      {
        metric: reason.metric,
        rate: reason.rate,
        limit,
        window_days: reason.windowDays,
        dashboard_url: `${base}/metrics`,
      },
      account(kind, "/metrics", (locale) => ({
        team: team.name,
        metric: accountMailPhrase({ locale, kind, key: reason.metric }),
        window: accountMailPhrase({
          locale,
          kind,
          key: `${reason.metric}Window`,
          values: { days: String(reason.windowDays) },
        }),
        rate: formatMailPercent(locale, reason.rate),
        limit: formatMailPercent(locale, limit),
        advice:
          kind === "deliverability.warning"
            ? accountMailPhrase({ locale, kind, key: `${reason.metric}Advice` })
            : "",
        shared: freePoolOwner(team, now) ? accountMailPhrase({ locale, kind, key: "shared" }) : "",
      })),
    );
  }

  // Sender domains: verification gained or lost is an episode per domain,
  // whichever surface moved it (dashboard, REST, the re-verify sweep). Only
  // domains that verified at least once take part; a domain that never did
  // has nothing to lose yet.
  const domainRows = await db
    .select({
      id: schema.domains.id,
      name: schema.domains.name,
      teamId: schema.domains.teamId,
      status: schema.domains.status,
    })
    .from(schema.domains)
    .where(isNotNull(schema.domains.verifiedAt));
  const domainClaims = await db
    .select({ teamId: schema.teamNotifications.teamId, kind: schema.teamNotifications.kind })
    .from(schema.teamNotifications)
    .where(like(schema.teamNotifications.kind, "domain.%"));
  const domainClaimed = new Set(domainClaims.map((c) => `${c.teamId}:${c.kind}`));
  const liveDomains = new Set(domainRows.map((d) => d.id));
  for (const c of domainClaims) {
    if (!liveDomains.has(c.kind.slice(c.kind.indexOf(":") + 1))) {
      await clearNotifications(db, { teamId: c.teamId, kind: c.kind });
    }
  }
  for (const d of domainRows) {
    const gained = `domain.verified:${d.id}`;
    const lost = `domain.lost:${d.id}`;
    const values = () => ({ domain: d.name });
    if (d.status === "verified") {
      if (domainClaimed.has(`${d.teamId}:${lost}`)) {
        await clearNotifications(db, { teamId: d.teamId, kind: lost });
      }
      if (await claimNotification(db, { teamId: d.teamId, kind: gained, periodKey: "episode" })) {
        const limit = await warmupCap(db, { teamId: d.teamId, domainId: d.id, at: now });
        await mailOwners(
          d.teamId,
          "domain.verified",
          account("domain.verified", `/domains/${d.id}`, (locale) => {
            const phrase = (key: string, phraseValues: Record<string, string> = {}) =>
              limit
                ? accountMailPhrase({ locale, kind: "domain.verified", key, values: phraseValues })
                : "";
            const perDay = limit?.cap.toLocaleString(locale) ?? "";
            return {
              domain: d.name,
              limit: limit?.fullAt
                ? phrase("limit", { perDay, date: formatMailDate(locale, limit.fullAt) })
                : phrase("limitUnknownAge", { perDay }),
              moving: phrase("moving"),
            };
          }),
        );
      }
      continue;
    }
    if (domainClaimed.has(`${d.teamId}:${gained}`)) {
      await clearNotifications(db, { teamId: d.teamId, kind: gained });
    }
    if (await claimNotification(db, { teamId: d.teamId, kind: lost, periodKey: "episode" })) {
      // SES marks a domain failed for good when its identity is gone or it
      // gave up on the records; anything else is a record that can come back.
      const kind = d.status === "failed" ? "domain.lost.identity" : "domain.lost";
      const path = d.status === "failed" ? "/domains" : `/domains/${d.id}`;
      await mailOwners(d.teamId, kind, account(kind, path, values));
    }
  }

  // Mail the new domain limit holds once the day's room is spent: one notice
  // per domain per UTC day, counting what waits when it goes out. Held mail
  // with room left goes out at the next drain, so it is no news. Read from
  // the few domains still under the limit, never from all parked mail.
  const e = schema.emails;
  const heldDomains = await db
    .select({ teamId: schema.domains.teamId, domainId: schema.domains.id })
    .from(schema.domains)
    .where(
      and(
        mayWarmUp(now),
        exists(
          db
            .select({ one: sql`1` })
            .from(e)
            .where(
              and(
                eq(e.teamId, schema.domains.teamId),
                eq(e.domainId, schema.domains.id),
                heldByNewDomainLimit(),
              ),
            ),
        ),
      ),
    );
  for (const { teamId, domainId } of heldDomains) {
    const kind = `domain.waiting:${domainId}`;
    if (domainClaimed.has(`${teamId}:${kind}`)) continue;
    const [limit] = await newDomainLimitStatus(db, { teamId, domainIds: [domainId], now });
    const spent = limit?.waiting ? limitSpent(limit) : null;
    if (!limit || !spent) continue;
    if (!(await claimNotification(db, { teamId, kind, periodKey: today }))) continue;
    const cap = spent === "pool" && limit.pool ? limit.pool.cap : limit.cap;
    await attempt(teamId, "domain.waiting", "mail", () =>
      mailOwners(
        teamId,
        "domain.waiting",
        account(
          "domain.waiting",
          `/emails?status=queued_quota&domain=${domainId}&source=all&range=all`,
          (locale) => ({
            waiting: accountMailPhrase({
              locale,
              kind: "domain.waiting",
              key: limit.waiting === 1 ? "waiting.one" : "waiting.other",
              values: { n: limit.waiting.toLocaleString(locale) },
            }),
            reached: accountMailPhrase({
              locale,
              kind: "domain.waiting",
              key: `reached.${spent}`,
              values: { domain: limit.name, cap: cap.toLocaleString(locale) },
            }),
            schedule: limit.fullAt
              ? accountMailPhrase({
                  locale,
                  kind: "domain.waiting",
                  key: "schedule",
                  values: { date: formatMailDate(locale, limit.fullAt) },
                })
              : accountMailPhrase({ locale, kind: "domain.waiting", key: "scheduleUnknownAge" }),
          }),
        ),
      ),
    );
  }

  // A team's first mail held by the new-account limit: the operator hears
  // of it once, claimed before the mail goes out.
  for (const team of await claimNewAccountAlerts(db, now)) {
    const kind = "monitor.new_account_held";
    try {
      const mailed = await mailOperator(
        db,
        deps.mailer,
        kind,
        `/console/safety/${team.teamId}`,
        (locale) => ({
          team: team.name,
          createdAt: formatMailDate(locale, team.createdAt),
          sent: team.sent.toLocaleString(locale),
        }),
        deps.appBaseUrl,
      );
      if (mailed) sent += 1;
    } catch (err) {
      console.error(`notifications.sweep: ${kind} for team ${team.teamId} failed`, err);
    }
  }

  // Limit requests: the operator hears of each new one, the team of each
  // answer. Each row's column is its claim, taken before the mail goes out.
  const lr = schema.domainLimitRequests;
  const asked = await db
    .select({
      id: lr.id,
      teamId: lr.teamId,
      team: schema.teams.name,
      domain: schema.domains.name,
      status: lr.status,
      sends: lr.sends,
      perDay: lr.perDay,
      source: lr.source,
      note: lr.note,
    })
    .from(lr)
    .innerJoin(schema.teams, eq(schema.teams.id, lr.teamId))
    .innerJoin(schema.domains, eq(schema.domains.id, lr.domainId))
    .where(isNull(lr.operatorNotifiedAt));
  for (const q of asked) {
    const [claimed] = await db
      .update(lr)
      .set({ operatorNotifiedAt: now })
      .where(and(eq(lr.id, q.id), isNull(lr.operatorNotifiedAt)))
      .returning({ id: lr.id });
    // Answered before the sweep saw it: nothing left to decide.
    if (!claimed || q.status !== "open") continue;
    const kind = "domain.limit_requested";
    try {
      const mailed = await mailOperator(
        db,
        deps.mailer,
        kind,
        `/console/safety/${q.teamId}`,
        (locale) => ({
          team: q.team,
          domain: q.domain,
          perDay: q.perDay.toLocaleString(locale),
          sends: accountMailPhrase({ locale, kind, key: `sends.${q.sends}` }),
          source: accountMailPhrase({ locale, kind, key: `source.${q.source}` }),
          noteLine: q.note
            ? accountMailPhrase({ locale, kind, key: "note", values: { note: q.note } })
            : "",
        }),
        deps.appBaseUrl,
      );
      if (mailed) sent += 1;
    } catch (err) {
      console.error(`notifications.sweep: ${kind} for request ${q.id} failed`, err);
    }
  }
  const answered = await db
    .select({
      id: lr.id,
      teamId: lr.teamId,
      domainId: lr.domainId,
      domain: schema.domains.name,
      status: lr.status,
      requestedBy: lr.requestedBy,
    })
    .from(lr)
    .innerJoin(schema.domains, eq(schema.domains.id, lr.domainId))
    .where(and(ne(lr.status, "open"), isNull(lr.outcomeNotifiedAt)));
  for (const a of answered) {
    const [claimed] = await db
      .update(lr)
      .set({ outcomeNotifiedAt: now })
      .where(and(eq(lr.id, a.id), isNull(lr.outcomeNotifiedAt)))
      .returning({ id: lr.id });
    if (!claimed) continue;
    const answer = a.status === "granted" ? "domain.limit_lifted" : "domain.limit_kept";
    await attempt(a.teamId, answer, `request ${a.id}`, async () => {
      // A declined domain that left the limit meanwhile (its age, clean
      // sending, a trust) hears that the limit is lifted, as it is.
      const cap =
        a.status === "granted"
          ? null
          : await warmupCap(db, { teamId: a.teamId, domainId: a.domainId, at: now });
      const kind = cap ? "domain.limit_kept" : "domain.limit_lifted";
      // Whoever asked hears back while still on the team, owner or not.
      const [requester] = a.requestedBy
        ? await db
            .select({ email: schema.user.email })
            .from(schema.user)
            .innerJoin(
              schema.teamMembers,
              and(
                eq(schema.teamMembers.userId, schema.user.id),
                eq(schema.teamMembers.teamId, a.teamId),
              ),
            )
            .where(eq(schema.user.id, a.requestedBy))
        : [];
      const fullAt = cap?.fullAt ?? null;
      await mailOwners(
        a.teamId,
        kind,
        account(kind, `/domains/${a.domainId}`, (locale) => ({
          domain: a.domain,
          grows: fullAt
            ? accountMailPhrase({
                locale,
                kind: "domain.limit_kept",
                key: "grows",
                values: { date: formatMailDate(locale, fullAt) },
              })
            : "",
        })),
        requester
          ? {
              also: {
                email: requester.email,
                locale: await accountLocale(db, accountEmailFrom(), requester.email),
              },
            }
          : undefined,
      );
    });
  }

  // Inboxes that need a person today: mail held in quarantine, sends waiting
  // for approval, sends the rules refused. Counts only: sender addresses and
  // subjects are a stranger's words and never reach this mail.
  const dayStart = new Date(`${today}T00:00:00.000Z`);
  const m = schema.receivedEmailInboxes;
  const drafts = schema.inboxDrafts;
  const activity = schema.inboxActivity;
  const attention = resultRows<{
    team_id: string;
    quarantined: number;
    drafts: number;
    refused: number;
  }>(
    await db.execute(sql`
      select team_id, sum(quarantined)::int as quarantined, sum(drafts)::int as drafts, sum(refused)::int as refused
      from (
        select ${m.teamId} as team_id, count(*) as quarantined, 0 as drafts, 0 as refused
        from ${m} where ${m.quarantinedAt} >= ${dayStart} group by ${m.teamId}
        union all
        select ${drafts.teamId}, 0, count(*), 0
        from ${drafts} where ${drafts.status} = 'pending_approval' and ${drafts.updatedAt} >= ${dayStart}
        group by ${drafts.teamId}
        union all
        select ${activity.teamId}, 0, 0, count(*)
        from ${activity} where ${activity.action} = 'email.refused' and ${activity.createdAt} >= ${dayStart}
        group by ${activity.teamId}
      ) counts
      group by team_id
    `),
  );
  for (const row of attention) {
    if (
      !(await claimNotification(db, {
        teamId: row.team_id,
        kind: "inbox.attention",
        periodKey: today,
      }))
    ) {
      continue;
    }
    await attempt(row.team_id, "inbox.attention", "mail", () =>
      mailOwners(
        row.team_id,
        "inbox.attention",
        account("inbox.attention", "/inboxes", (locale) => ({
          counts: mailCountList(locale, "inbox.attention", {
            quarantined: row.quarantined,
            drafts: row.drafts,
            refused: row.refused,
          }),
        })),
      ),
    );
  }

  // Security receipts off the audit trail, one per row. A row for a team
  // that is gone is skipped by the join; claims for rows that left the
  // window are dropped, since those rows are never read again.
  const auditSince = new Date(now.getTime() - DAY_MS);
  const auditActions = [...AUDIT_MAILED];
  await db.delete(schema.teamNotifications).where(
    and(
      inArray(schema.teamNotifications.kind, auditActions),
      notInArray(
        schema.teamNotifications.periodKey,
        db
          .select({ id: sql<string>`${schema.auditLog.id}::text` })
          .from(schema.auditLog)
          .where(
            and(
              inArray(schema.auditLog.action, auditActions),
              gt(schema.auditLog.createdAt, auditSince),
            ),
          ),
      ),
    ),
  );
  const auditRows = await db
    .select({
      id: schema.auditLog.id,
      teamId: schema.teams.id,
      team: schema.teams.name,
      actorId: schema.auditLog.actorId,
      action: schema.auditLog.action,
      target: schema.auditLog.target,
      data: schema.auditLog.data,
    })
    .from(schema.auditLog)
    .innerJoin(schema.teams, eq(schema.teams.id, schema.auditLog.teamId))
    .where(
      and(inArray(schema.auditLog.action, auditActions), gt(schema.auditLog.createdAt, auditSince)),
    )
    .orderBy(schema.auditLog.createdAt);
  const from = accountEmailFrom();
  for (const row of auditRows) {
    const action = row.action as AuditMailed;
    if (!(await claimNotification(db, { teamId: row.teamId, kind: action, periodKey: row.id }))) {
      continue;
    }
    await attempt(row.teamId, action, `audit row ${row.id}`, async () => {
      const targetId = row.target?.slice(row.target.indexOf(":") + 1) ?? "";
      const data = row.data ?? {};
      const actor = parseAuditActor(row.actorId);
      const actorUser =
        actor.kind === "user"
          ? (
              await db
                .select({
                  name: schema.user.name,
                  email: schema.user.email,
                  // Still a member: someone removed since must not learn the key's prefix and last four.
                  member: sql<boolean>`exists (select 1 from ${schema.teamMembers} where ${schema.teamMembers.teamId} = ${row.teamId} and ${schema.teamMembers.userId} = ${actor.id})`,
                })
                .from(schema.user)
                .where(eq(schema.user.id, actor.id))
            )[0]
          : undefined;
      const actorLabel = (locale: MailLocale) =>
        actorUser
          ? actorUser.name || actorUser.email
          : accountMailPhrase({
              locale,
              kind: "api_key.created",
              key:
                actor.kind === "api_key"
                  ? "apiKeyActor"
                  : actor.kind === "oauth"
                    ? "mcpActor"
                    : "systemActor",
            });
      if (action === "api_key.created") {
        const [key] = await db
          .select({
            name: schema.apiKeys.name,
            prefix: schema.apiKeys.tokenPrefix,
            last4: schema.apiKeys.last4,
            permission: schema.apiKeys.permission,
            domainId: schema.apiKeys.domainId,
          })
          .from(schema.apiKeys)
          .where(eq(schema.apiKeys.id, targetId));
        if (!key) throw new Error("api key row missing");
        const [domain] = key.domainId
          ? await db
              .select({ name: schema.domains.name })
              .from(schema.domains)
              .where(eq(schema.domains.id, key.domainId))
          : [];
        await mailOwners(
          row.teamId,
          action,
          account(action, "/api-keys", (locale) => ({
            team: row.team,
            actor: actorLabel(locale),
            name: typeof data.name === "string" ? data.name : key.name,
            prefix: key.prefix,
            last4: key.last4,
            permission: accountMailPhrase({ locale, kind: action, key: key.permission }),
            scope: domain
              ? accountMailPhrase({
                  locale,
                  kind: action,
                  key: "scope",
                  values: { domain: domain.name },
                })
              : "",
          })),
          actorUser?.member
            ? {
                also: {
                  email: actorUser.email,
                  locale: await accountLocale(db, from, actorUser.email),
                },
              }
            : undefined,
        );
      } else if (action === "webhook.secret_rotated") {
        const url = typeof data.url === "string" ? data.url : "";
        const expires =
          typeof data.previousSecretExpiresAt === "string"
            ? new Date(data.previousSecretExpiresAt)
            : null;
        let host = url;
        try {
          host = new URL(url).host;
        } catch {}
        await mailOwners(
          row.teamId,
          action,
          account(action, `/webhooks/${targetId}`, (locale) => ({
            team: row.team,
            actor: actorLabel(locale),
            url,
            host,
            deadline: expires
              ? accountMailPhrase({
                  locale,
                  kind: action,
                  key: "overlap",
                  values: { until: formatMailDateTime(locale, expires) },
                })
              : accountMailPhrase({ locale, kind: action, key: "immediately" }),
          })),
        );
      } else {
        const [joiner] = await db
          .select({ name: schema.user.name, email: schema.user.email })
          .from(schema.user)
          .where(eq(schema.user.id, targetId));
        if (!joiner) throw new Error("joined user missing");
        const role = typeof data.role === "string" ? data.role : "member";
        await mailOwners(
          row.teamId,
          action,
          account(action, "/settings", (locale) => ({
            team: row.team,
            name: joiner.name || joiner.email,
            email: joiner.email,
            role: accountMailPhrase({ locale, kind: action, key: role }),
          })),
          { except: joiner.email },
        );
      }
    });
  }

  for (const t of await findBroadcastLikeTeams(db, now)) {
    if (
      !(await claimNotification(db, {
        teamId: t.teamId,
        kind: USE_BROADCASTS_KIND,
        periodKey: "once",
      }))
    ) {
      continue;
    }
    await attempt(t.teamId, "advice.use_broadcasts", "mail", () =>
      mailOwners(
        t.teamId,
        "advice.use_broadcasts",
        account("advice.use_broadcasts", "/broadcasts", (locale) => ({
          team: t.name,
          count: t.apiEmails.toLocaleString(locale),
          docs: BROADCASTS_DOCS_URL,
        })),
      ),
    );
  }

  if (deps.isCloud) {
    // Paid plans: a cancellation a few days out, and a period that lapsed
    // past its grace without Stripe saying so (the day effectivePlan starts
    // answering free). The downgrade claim is keyed by the period end, the
    // key the webhook route uses, so whichever notices first is the one.
    const paid = await db
      .select({
        id: schema.teams.id,
        name: schema.teams.name,
        plan: schema.teams.plan,
        planQuota: schema.teams.planQuota,
        currentPeriodEnd: schema.teams.currentPeriodEnd,
        cancelAt: schema.teams.cancelAt,
      })
      .from(schema.teams)
      .where(ne(schema.teams.plan, "free"));
    for (const t of paid) {
      const endsAt = t.cancelAt;
      if (
        endsAt &&
        endsAt.getTime() > now.getTime() &&
        endsAt.getTime() <= now.getTime() + CANCEL_REMINDER_DAYS * DAY_MS &&
        (await claimNotification(db, {
          teamId: t.id,
          kind: "billing.cancel_reminder",
          periodKey: endsAt.toISOString(),
        }))
      ) {
        await mailOwners(
          t.id,
          "billing.cancel_reminder",
          account("billing.cancel_reminder", "/settings/billing", (locale) => ({
            team: t.name,
            plan: planLabel(t.plan, t.planQuota),
            date: formatMailDate(locale, endsAt),
            cap: planCapPhrase(locale, t.plan, t.planQuota),
            freeCap: freeCapText(locale),
          })),
        );
      }
      if (
        t.currentPeriodEnd &&
        effectivePlan(t.plan, t.currentPeriodEnd, now) === "free" &&
        (await reportPlanMove(db, deps.mailer, base, t, t, { ...t, plan: "free" }))
      ) {
        sent += 1;
      }
    }
  }

  return { sent };
}
