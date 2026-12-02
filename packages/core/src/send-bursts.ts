import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, eq, gt, gte, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import { SYSTEM_MAIL_TAG } from "./accept-email.js";
import { firstRow } from "./driver-result.js";
import { providerFamilySql } from "./mailbox-provider-sql.js";
import { instanceSettings } from "./monitor-settings.js";
import { DAY_MS } from "./utc-day.js";

const HOUR_MS = 3600_000;
/** The newest sends a candidate's shares are read from, so one read stays bounded. */
const SEND_BURST_SAMPLE = 10_000;

export interface SendBurst {
  teamId: string;
  name: string;
  createdAt: Date;
  /** Sent over the window, from the hourly counters. */
  sent: number;
  /** The sample the shares are read from. */
  sample: number;
  /** Of the sample: sends with one recipient, sends outside a broadcast. */
  single: number;
  api: number;
  /** The provider family most of the sample went to, and how many. */
  family: string;
  familyCount: number;
}

/**
 * Young teams whose recent sending looks like a list blast: at least
 * burstMinSent sent over the last burstWindowHours by a team younger than
 * burstTeamAgeDays, burstSingleShare of it to one recipient each and
 * burstProviderShare of it to one provider family. Each is claimed
 * (teams.send_burst_alerted_at) before it is returned, so a team alerts
 * once. Teams an operator vouched for or lifted the new-account limit of are
 * left out. Off while burstMinSent is 0.
 */
export async function claimSendBursts(db: Db, now: Date): Promise<SendBurst[]> {
  const s = await instanceSettings(db);
  if (!s.burstMinSent) return [];
  const h = schema.usageCountersHourly;
  const t = schema.teams;
  const m = schema.teamMonitor;
  const since = new Date(
    Math.floor((now.getTime() - s.burstWindowHours * HOUR_MS) / HOUR_MS) * HOUR_MS,
  );
  const sent = sql<number>`sum(${h.sent})::int`;
  const candidates = await db
    .select({ teamId: t.id, name: t.name, createdAt: t.createdAt, sent })
    .from(h)
    .innerJoin(t, eq(t.id, h.teamId))
    .leftJoin(m, eq(m.teamId, t.id))
    .where(
      and(
        gte(h.hour, since),
        gt(t.createdAt, new Date(now.getTime() - s.burstTeamAgeDays * DAY_MS)),
        ne(t.plan, "system"),
        isNull(t.suspendedAt),
        isNull(t.sendBurstAlertedAt),
        or(isNull(m.vouchedAt), lte(m.vouchUntil, now)),
        or(isNull(m.limitBypassAt), lte(m.limitBypassUntil, now)),
      ),
    )
    .groupBy(t.id, t.name, t.createdAt)
    .having(sql`sum(${h.sent}) >= ${s.burstMinSent}`);
  const bursts: SendBurst[] = [];
  for (const c of candidates) {
    const family = providerFamilySql(sql`lower(rtrim(split_part(s.recipient, '@', -1), '>'))`);
    const shares = firstRow<{
      sample: number;
      single: number;
      api: number;
      family: string | null;
      family_count: number | null;
    }>(
      await db.execute(sql`
        with s as (
          select e."to"->>0 as recipient, e.broadcast_id,
            jsonb_array_length(e."to") + coalesce(jsonb_array_length(e.cc), 0)
              + coalesce(jsonb_array_length(e.bcc), 0) as recipients
          from emails e
          where e.team_id = ${c.teamId}
            and e.created_at >= ${since.toISOString()}::timestamptz
            and e.sent_at is not null
          order by e.created_at desc
          limit ${SEND_BURST_SAMPLE}
        ), f as (
          select ${family} as family, count(*)::int as n from s group by 1 order by 2 desc limit 1
        )
        select count(*)::int as sample,
          count(*) filter (where s.recipients = 1)::int as single,
          count(*) filter (where s.broadcast_id is null)::int as api,
          (select family from f) as family,
          (select n from f) as family_count
        from s
      `),
    );
    if (!shares || shares.sample === 0 || !shares.family) continue;
    if (shares.single / shares.sample < s.burstSingleShare) continue;
    if ((shares.family_count ?? 0) / shares.sample < s.burstProviderShare) continue;
    const [claimed] = await db
      .update(t)
      .set({ sendBurstAlertedAt: now })
      .where(and(eq(t.id, c.teamId), isNull(t.sendBurstAlertedAt)))
      .returning({ id: t.id });
    if (!claimed) continue;
    bursts.push({
      ...c,
      sample: shares.sample,
      single: shares.single,
      api: shares.api,
      family: shares.family,
      familyCount: shares.family_count ?? 0,
    });
  }
  return bursts;
}

/** The notice a team gets, once, when its API mail reads as a campaign. */
export const USE_BROADCASTS_KIND = "advice.use_broadcasts";

/**
 * What makes a team's transactional API mail read as a newsletter. A receipt
 * or one-time-code flow also repeats one subject to single recipients, so the
 * subject rule needs a list sign as well: the body's unsubscribe link (the
 * insights' marketing flag) or the sender's own List-Unsubscribe header. The
 * fallback catches campaigns whose subject changes per recipient or per
 * issue but nearly every copy carries a list sign.
 */
const BROADCAST_LIKE = {
  windowHours: 24,
  minSent: 1000,
  sample: 2000,
  singleShare: 0.9,
  topSubjectRecipients: 500,
  topSubjectShare: 0.5,
  listShare: 0.5,
  fallbackMinSample: 1000,
  fallbackListShare: 0.8,
} as const;

export interface BroadcastLikeTeam {
  teamId: string;
  name: string;
  /** Emails the team handed to the API or SMTP over the window, sent or not. */
  apiEmails: number;
}

/**
 * Teams sending newsletter-shaped mail through the transactional API rather
 * than as broadcasts: BROADCAST_LIKE.minSent sent over the last day, and the
 * newest topic-less API sends single-recipient copies of one subject with
 * list signs (or, with varying subjects, nearly all with list signs). System
 * teams, suspended teams and teams already told are left out. Nothing is
 * claimed here: the caller claims USE_BROADCASTS_KIND before mailing.
 */
export async function findBroadcastLikeTeams(db: Db, now: Date): Promise<BroadcastLikeTeam[]> {
  const b = BROADCAST_LIKE;
  const h = schema.usageCountersHourly;
  const t = schema.teams;
  const n = schema.teamNotifications;
  const since = new Date(Math.floor((now.getTime() - b.windowHours * HOUR_MS) / HOUR_MS) * HOUR_MS);
  const candidates = await db
    .select({ teamId: t.id, name: t.name })
    .from(h)
    .innerJoin(t, eq(t.id, h.teamId))
    .where(
      and(
        gte(h.hour, since),
        ne(t.plan, "system"),
        isNull(t.suspendedAt),
        notExists(
          db
            .select({ one: sql`1` })
            .from(n)
            .where(and(eq(n.teamId, t.id), eq(n.kind, USE_BROADCASTS_KIND))),
        ),
      ),
    )
    .groupBy(t.id, t.name)
    .having(sql`sum(${h.sent}) >= ${b.minSent}`);
  const found: BroadcastLikeTeam[] = [];
  for (const c of candidates) {
    // Walks emails_team_tx_created_idx newest first and stops at the sample
    // size whatever it holds: a team whose API mail all carries topics, which
    // is checked every sweep, never reads its whole day.
    const r = firstRow<{
      sample: number;
      single: number;
      listy: number;
      top_n: number | null;
      top_recipients: number | null;
    }>(
      await db.execute(sql`
        with recent as (
          select e.id, e.subject, e.headers, e."to", e.cc, e.bcc, e.topic_id, e.tags
          from emails e
          where e.team_id = ${c.teamId}
            and e.broadcast_id is null
            and e.created_at >= ${since.toISOString()}::timestamptz
          order by e.created_at desc, e.id desc
          limit ${b.sample}
        ), s as (
          select r.id, r.subject, r.headers, lower(r."to"->>0) as recipient,
            jsonb_array_length(r."to") + coalesce(jsonb_array_length(r.cc), 0)
              + coalesce(jsonb_array_length(r.bcc), 0) as recipients
          from recent r
          where r.topic_id is null and (r.tags ->> ${SYSTEM_MAIL_TAG}) is null
        ), top as (
          select count(*)::int as n, count(distinct s.recipient)::int as recipients
          from s group by s.subject order by 1 desc limit 1
        ), m as (
          select coalesce(i.marketing, false) as marketing,
            exists (
              select 1 from jsonb_object_keys(coalesce(s.headers, '{}'::jsonb)) k
              where lower(k) = 'list-unsubscribe'
            ) as unsub,
            s.recipients
          from s left join email_insights i on i.email_id = s.id
        )
        select count(*)::int as sample,
          count(*) filter (where m.recipients = 1)::int as single,
          count(*) filter (where m.marketing or m.unsub)::int as listy,
          (select top.n from top) as top_n,
          (select top.recipients from top) as top_recipients
        from m
      `),
    );
    if (!r || r.sample === 0 || r.single / r.sample < b.singleShare) continue;
    const campaign =
      (r.top_recipients ?? 0) >= b.topSubjectRecipients &&
      (r.top_n ?? 0) / r.sample >= b.topSubjectShare &&
      r.listy / r.sample >= b.listShare;
    const personalised =
      r.sample >= b.fallbackMinSample && r.listy / r.sample >= b.fallbackListShare;
    if (!campaign && !personalised) continue;
    const [count] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.teamId, c.teamId),
          isNull(schema.emails.broadcastId),
          gte(schema.emails.createdAt, since),
        ),
      );
    found.push({ ...c, apiEmails: count?.n ?? 0 });
  }
  return found;
}
