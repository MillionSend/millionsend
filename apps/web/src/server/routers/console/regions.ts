import {
  EMAIL_RETENTION_DAYS_DEFAULT,
  env,
  isCloudDeployment,
  isCloudflareRegion,
  SES_MAX_SEND_RATE_DEFAULT,
  SES_TRANSACTIONAL_RESERVE_DEFAULT,
  sendingRegions,
  sesTenantsEnabled,
} from "@millionsend/config";
import {
  BREAKER_SES_COMPLAINT_RATE,
  bulkShare,
  clampReserve,
  committedDailyVolume,
  getInstanceSettings,
  holdRegion,
  pacingHorizonDays,
  pausedRegions,
  planRegionSend,
  regionBulkCounts,
  regionCounterTotals,
  regionDailyPeaks,
  regionWindowCounts,
  releaseRegion,
  SES_COMPLAINT_PAUSE_RATE,
  SES_COMPLAINT_REVIEW_RATE,
  SES_TRANSACTIONAL_RESERVE_MAX,
  SES_TRANSACTIONAL_RESERVE_MIN,
  sendingBroadcasts,
  sesComplaintReadings,
  transactionalSent24h,
  usableReserve,
} from "@millionsend/core";
import { schema } from "@millionsend/db";
import {
  createQuotaRequestClient,
  type QuotaRequestClient,
  requestSesDailyQuota,
  SES_REGIONS,
} from "@millionsend/ses";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { type RegionAccountDeps, servedRegionAccounts } from "../../console/ses-regions";
import { operatorProcedure, router } from "../../trpc";
import { effectiveSetting } from "../system";
import { emptyDaily, regionDailySends } from "./series";
import { auditOperator } from "./shared";

/** SES list prices per 1,000 emails, in cents, by pricing plan; tenants add their own line. */
const RATE_CENTS_PER_1K: Record<string, number> = { NONE: 10, ESSENTIALS: 16 };
const ALA_CARTE_CENTS_PER_1K = 10;
const TENANT_CENTS_PER_1K = 0.5;

export interface ConsoleRegionDeps {
  quotaClient(region: string): QuotaRequestClient;
  accounts?: RegionAccountDeps | undefined;
}

const defaultDeps: ConsoleRegionDeps = {
  quotaClient: (region) =>
    createQuotaRequestClient({
      region,
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    }),
};

const regionInput = z.object({ region: z.string().min(1).max(32) });

/** A served route: an SES region or Cloudflare's lane, whose breaker and reserve work alike. */
function assertServed(region: string): void {
  if (!sendingRegions().includes(region)) throw new TRPCError({ code: "NOT_FOUND" });
}

/** Headroom the hint leaves over the week's transactional peak before it suggests a reserve. */
const HINT_HEADROOM = 1.3;

/**
 * The smallest reserve (steps of five) whose usable part covers the week's
 * transactional peak with headroom, never under the default: a hint beside
 * the field, never applied on its own.
 */
function suggestedReserve(max24h: number | null, txPeak7d: number): number {
  if (max24h === null || max24h <= 0) return SES_TRANSACTIONAL_RESERVE_DEFAULT;
  for (let p = SES_TRANSACTIONAL_RESERVE_DEFAULT; p <= SES_TRANSACTIONAL_RESERVE_MAX; p += 5) {
    if (usableReserve(max24h, p) >= txPeak7d * HINT_HEADROOM) return p;
  }
  return SES_TRANSACTIONAL_RESERVE_MAX;
}

export function createConsoleRegionsRouter(deps: ConsoleRegionDeps = defaultDeps) {
  const accounts = (fresh = false) =>
    servedRegionAccounts({ fresh, ...(deps.accounts ? { deps: deps.accounts } : {}) });
  return router({
    /** Every served region with its live SES state, plus the SES regions the product knows but does not serve. */
    list: operatorProcedure.query(async ({ ctx }) => {
      const now = new Date();
      const served = sendingRegions();
      const monthDays = now.getUTCDate();
      const d = schema.domains;
      const defaultRegion = served[0];
      const [
        regionAccounts,
        settings,
        day,
        week,
        month,
        paused,
        domains,
        daily,
        peaks,
        bulk,
        sending,
        committedPerDay,
        sesReadings,
      ] = await Promise.all([
        accounts(),
        getInstanceSettings(ctx.db),
        regionWindowCounts(ctx.db, { now, hours: 24 }),
        regionCounterTotals(ctx.db, { now, days: 7 }),
        regionCounterTotals(ctx.db, { now, days: monthDays }),
        pausedRegions(ctx.db),
        ctx.db
          .select({ region: d.region, n: sql<number>`count(*)::int` })
          .from(d)
          .where(eq(d.status, "verified"))
          .groupBy(d.region),
        regionDailySends(ctx.db, { now, days: 7 }),
        Promise.all(
          served.map(
            async (region) =>
              [region, await regionDailyPeaks(ctx.db, { region, days: 7, now })] as const,
          ),
        ).then((rows) => new Map(rows)),
        regionBulkCounts(ctx.db, now),
        sendingBroadcasts(ctx.db),
        isCloudDeployment() ? committedDailyVolume(ctx.db, now) : Promise.resolve(null),
        sesComplaintReadings(ctx.db, now),
      ]);
      // Env values are raw strings when validation is skipped (tests), hence Number().
      const horizonDays = pacingHorizonDays(
        settings.emailRetentionDays ??
          Number(env.EMAIL_RETENTION_DAYS ?? EMAIL_RETENTION_DAYS_DEFAULT),
      );
      const ceiling =
        settings.sesMaxSendRate ?? Number(env.SES_MAX_SEND_RATE ?? SES_MAX_SEND_RATE_DEFAULT);
      const reserve = effectiveSetting(
        settings.sesTransactionalReserve,
        process.env.SES_TRANSACTIONAL_RESERVE,
        SES_TRANSACTIONAL_RESERVE_DEFAULT,
      );
      // The split only means something against a finite quota.
      const quotaOf = (account: (typeof regionAccounts)[number]) =>
        account.ok && account.overview.quota.max24h > 0 ? account.overview.quota.max24h : null;
      const defaultAccount = regionAccounts.find((a) => a.region === defaultRegion);
      const defaultQuota = defaultAccount ? quotaOf(defaultAccount) : null;
      const defaultPeak = defaultRegion ? (peaks.get(defaultRegion)?.txPeak ?? 0) : 0;
      const tenants = sesTenantsEnabled();
      const domainsByRegion = new Map(domains.map((r) => [r.region, r.n]));
      const breakers = new Map(paused.map((p) => [p.region, p]));
      const heldIds = [...new Set(paused.flatMap((p) => p.heldTeams ?? []))];
      const heldNames = new Map(
        heldIds.length === 0
          ? []
          : (
              await ctx.db
                .select({ id: schema.teams.id, name: schema.teams.name })
                .from(schema.teams)
                .where(inArray(schema.teams.id, heldIds))
            ).map((t) => [t.id, t.name]),
      );
      // One planner run per region with a broadcast still going out: when
      // the last of them finishes, for the queue row and the notice.
      const lastFinishes = new Map(
        await Promise.all(
          regionAccounts.map(async (account) => {
            const inRegion = sending.filter((b) => b.region === account.region);
            if (!account.ok || inRegion.length === 0) return [account.region, null] as const;
            const plan = await planRegionSend(ctx.db, {
              region: account.region,
              account: account.overview.quota,
              reservePercent: reserve.value,
              rateCeiling: ceiling,
              horizonDays,
              now,
            });
            const ends = plan.estimates.flatMap((e) => (e.finishesAt ? [e.finishesAt] : []));
            return [
              account.region,
              ends.length > 0 ? new Date(Math.max(...ends.map((d) => d.getTime()))) : null,
            ] as const;
          }),
        ),
      );
      return {
        committedPerDay,
        served: regionAccounts.map((account) => {
          const region = account.region;
          const counts24 = day.get(region);
          const counts7 = week.get(region);
          const sentMonth = month.get(region)?.sent ?? 0;
          const plan = account.ok ? account.overview.pricingPlan : null;
          // SES's list prices; Cloudflare bills its lane on its own plan.
          const onCloudflare = isCloudflareRegion(region);
          const rate = onCloudflare
            ? 0
            : (RATE_CENTS_PER_1K[plan ?? "NONE"] ?? ALA_CARTE_CENTS_PER_1K);
          const breaker = breakers.get(region);
          const quota = quotaOf(account);
          const share = quota === null ? null : bulkShare(quota, reserve.value);
          const bulkSent24h = bulk.get(region)?.sent24h ?? 0;
          const bulkQueued = bulk.get(region)?.queued ?? 0;
          const inRegion = sending.filter((b) => b.region === region);
          return {
            region,
            served: true as const,
            // What broadcasts may hold in the rolling window, and what the
            // total gate really protects above it; null without a finite quota.
            share,
            usableReserve: quota === null ? null : usableReserve(quota, reserve.value),
            bulkSent24h,
            txSent24h: account.ok
              ? transactionalSent24h({
                  sesSentLast24h: account.overview.quota.sentLast24h,
                  allSent24h: bulk.get(region)?.allSent24h ?? 0,
                  bulkSent24h,
                })
              : null,
            room: share === null ? null : Math.max(0, share - bulkSent24h - bulkQueued),
            bulkParked: inRegion.reduce((n, b) => n + b.parked, 0),
            waitingBroadcasts: inRegion.filter((b) => b.parked > 0).length,
            lastFinishesAt: lastFinishes.get(region) ?? null,
            txPeak7d: peaks.get(region)?.txPeak ?? 0,
            bulkPeak7d: peaks.get(region)?.bulkPeak ?? 0,
            status: !account.ok
              ? ("unreachable" as const)
              : account.overview.productionAccess
                ? ("serving" as const)
                : ("sandbox" as const),
            probedAt: account.probedAt,
            latencyMs: account.ok ? account.latencyMs : null,
            error: account.ok ? null : account.message,
            account: account.ok ? account.overview : null,
            domainsVerified: domainsByRegion.get(region) ?? 0,
            sent24h: counts24?.sent ?? 0,
            // SES's own complaint rate as the breaker judges it; null while it
            // judges our own count instead, `read` telling a failed read from
            // SES publishing no rate.
            sesComplaintRate: sesReadings.get(region)?.rate ?? null,
            sesComplaintRead: sesReadings.get(region)?.read ?? false,
            week: counts7
              ? {
                  sent: counts7.sent,
                  hardBounceRate: counts7.sent > 0 ? counts7.hardBounced / counts7.sent : 0,
                  // Our estimate of SES's rate, the one the breaker judges while
                  // SES's own can't be read.
                  complaintRate:
                    counts7.complaintSent > 0 ? counts7.complained / counts7.complaintSent : 0,
                }
              : null,
            breaker: breaker
              ? {
                  paused: true as const,
                  manualReason: breaker.manualReason,
                  reason: breaker.reason,
                  pausedAt: breaker.pausedAt,
                  // The teams whose broadcasts it holds (a deleted one drops
                  // out); null holds every team's.
                  heldTeams:
                    breaker.heldTeams?.flatMap((id) => {
                      const name = heldNames.get(id);
                      return name === undefined ? [] : [{ id, name }];
                    }) ?? null,
                }
              : null,
            daily: daily.get(region) ?? emptyDaily(now, 7),
            provider: onCloudflare ? ("cloudflare" as const) : ("ses" as const),
            cost: {
              sentThisMonth: sentMonth,
              plan,
              centsPer1k: onCloudflare ? null : rate + (tenants ? TENANT_CENTS_PER_1K : 0),
              cents: onCloudflare
                ? null
                : Math.round((sentMonth / 1000) * (rate + (tenants ? TENANT_CENTS_PER_1K : 0))),
              tenants: tenants && !onCloudflare,
            },
          };
        }),
        known: SES_REGIONS.filter((r) => !served.includes(r)).map((region) => ({ region })),
        reserve: {
          percent: reserve.value,
          source: reserve.source,
          min: SES_TRANSACTIONAL_RESERVE_MIN,
          max: SES_TRANSACTIONAL_RESERVE_MAX,
          // The default region's week: the hint beside the field.
          hint: {
            txPeak7d: defaultPeak,
            usableReserveNow:
              defaultQuota === null ? null : usableReserve(defaultQuota, reserve.value),
            suggested: suggestedReserve(defaultQuota, defaultPeak),
          },
        },
        complaintLines: {
          sesReview: SES_COMPLAINT_REVIEW_RATE,
          sesPause: SES_COMPLAINT_PAUSE_RATE,
          breaker: BREAKER_SES_COMPLAINT_RATE,
        },
        cloud: isCloudDeployment(),
        defaultRegion: served[0] ?? env.AWS_REGION,
        envRegions: env.AWS_REGIONS ?? null,
      };
    }),

    /** Re-read GetAccount in every served region now (or one), past the minute cache. */
    refresh: operatorProcedure
      .input(z.object({ region: z.string().optional() }).optional())
      .mutation(async ({ input }) => {
        const results = await accounts(true);
        return results
          .filter((r) => !input?.region || r.region === input.region)
          .map((r) => ({
            region: r.region,
            ok: r.ok,
            latencyMs: r.ok ? r.latencyMs : null,
            message: r.ok ? null : r.message,
          }));
      }),

    /** The real numbers a production-access request is written from. */
    accessRequestFacts: operatorProcedure.input(regionInput).query(async ({ ctx, input }) => {
      assertServed(input.region);
      const now = new Date();
      const d = schema.domains;
      const [teams, daily, day, week, aligned] = await Promise.all([
        ctx.db
          .select({ n: sql<number>`count(distinct ${d.teamId})::int` })
          .from(d)
          .where(and(eq(d.region, input.region), eq(d.status, "verified")))
          .then((r) => r[0]?.n ?? 0),
        regionDailySends(ctx.db, { now, days: 30 }),
        regionWindowCounts(ctx.db, { now, hours: 24 }),
        regionCounterTotals(ctx.db, { now, days: 7 }),
        ctx.db
          .select({
            total: sql<number>`count(*)::int`,
            dmarc: sql<number>`count(*) filter (where ${d.dmarcPolicy} is not null)::int`,
          })
          .from(d)
          .where(and(eq(d.region, input.region), eq(d.status, "verified")))
          .then((r) => r[0] ?? { total: 0, dmarc: 0 }),
      ]);
      const w = week.get(input.region);
      return {
        region: input.region,
        teams,
        sent24h: day.get(input.region)?.sent ?? 0,
        peak30d: Math.max(0, ...(daily.get(input.region) ?? []).map((p) => p.sent)),
        hardBounceRate7d: w && w.sent > 0 ? w.hardBounced / w.sent : 0,
        complaintRate7d: w && w.complaintSent > 0 ? w.complained / w.complaintSent : 0,
        domainsVerified: aligned.total,
        domainsWithDmarc: aligned.dmarc,
      };
    }),

    /** Hold a region's broadcasts by hand; the breaker cron leaves it alone until released. */
    hold: operatorProcedure
      .input(regionInput.extend({ reason: z.string().trim().min(1).max(500) }))
      .mutation(async ({ ctx, input }) => {
        assertServed(input.region);
        await holdRegion(ctx.db, input.region, input.reason);
        await auditOperator(ctx, {
          teamId: null,
          action: "region.breaker_opened",
          target: { type: "region", id: input.region },
          metadata: { reason: input.reason, manual: true },
        });
      }),

    release: operatorProcedure.input(regionInput).mutation(async ({ ctx, input }) => {
      assertServed(input.region);
      await releaseRegion(ctx.db, input.region);
      await auditOperator(ctx, {
        teamId: null,
        action: "region.breaker_closed",
        target: { type: "region", id: input.region },
        metadata: { manual: true },
      });
    }),

    /** The share of every region's quota kept for transactional mail; clamped, stored on the instance row, audited. */
    setReserve: operatorProcedure
      .input(z.object({ percent: z.number().int() }))
      .mutation(async ({ ctx, input }) => {
        const percent = clampReserve(input.percent);
        const before = effectiveSetting(
          (await getInstanceSettings(ctx.db)).sesTransactionalReserve,
          process.env.SES_TRANSACTIONAL_RESERVE,
          SES_TRANSACTIONAL_RESERVE_DEFAULT,
        ).value;
        await ctx.db
          .insert(schema.instanceSettings)
          .values({ id: 1, sesTransactionalReserve: percent })
          .onConflictDoUpdate({
            target: schema.instanceSettings.id,
            set: { sesTransactionalReserve: percent, updatedAt: new Date() },
          });
        await auditOperator(ctx, {
          teamId: null,
          action: "instance.reserve_updated",
          metadata: { from: before, to: percent },
        });
        return { percent };
      }),

    /** File a daily quota raise through Service Quotas; access_denied means the operator pastes the request instead. */
    requestQuota: operatorProcedure
      .input(
        regionInput.extend({
          desired: z.number().int().min(1).max(100_000_000),
          justification: z.string().trim().max(2000).default(""),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        assertServed(input.region);
        // Service Quotas is AWS's: Cloudflare's quota is raised with Cloudflare.
        if (isCloudflareRegion(input.region)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Cloudflare's sending quota is raised with Cloudflare, not through Service Quotas",
          });
        }
        const result = await requestSesDailyQuota(deps.quotaClient(input.region), input.desired);
        if (result.ok) {
          await auditOperator(ctx, {
            teamId: null,
            action: "region.quota_requested",
            target: { type: "region", id: input.region },
            metadata: {
              desired: input.desired,
              requestId: result.requestId,
              status: result.status,
              justification: input.justification,
            },
          });
        }
        return result;
      }),
  });
}

export const consoleRegionsRouter = createConsoleRegionsRouter();
