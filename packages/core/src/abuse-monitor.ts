import { createHmac, hkdfSync } from "node:crypto";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { JudgeBlockInput } from "./abuse-judge/block.js";
import { opaqueFacts } from "./abuse-judge/body.js";
import type { JudgeVerdict } from "./abuse-judge/types.js";
import {
  abuseRules,
  DEFAULT_ABUSE_RULES,
  fromAbuseRules,
  IMAGE_QUESTION_PREFIX,
} from "./abuse-rules.js";
import { recordAudit } from "./audit.js";
import { countInvisible } from "./customer-text.js";
import { isShortener } from "./email-insights.js";
import { imitatedBrandIn, plainWords } from "./imitated-brands.js";
import { extractLinks } from "./links.js";
import { MONITOR_SETTING_DEFAULTS, type MonitorSettings } from "./monitor-settings.js";
import {
  isFreeHostName,
  isLoopbackHost,
  ownerDomain,
  registeredName,
  registrableDomain,
} from "./org-domain.js";
import { parseMailbox, parseSingleSender } from "./sender-address.js";
import { fetchTeamStanding, suspendTeam } from "./team-standing.js";
import { DAY_MS, utcDay } from "./utc-day.js";

/**
 * The content monitor's sampling and risk model. A new team's mail in its
 * first window and its broadcasts, and any team's mail to a destination it
 * has not cleared or from the shared domain to someone who never wrote in,
 * are judged before SES takes them (screening.ts holds that gate); the rest
 * is drawn by a keyed draw after SES accepts it. Verdicts decay into a
 * per-team risk that opens the monitor flag, alerts the operator and, for a
 * new team, pauses broadcasts; a confident phishing verdict on a new team, a
 * slightly less confident one while its sending domain is young, or a run of
 * those within a week, holds all of its sending for review. The draw after a
 * send is safe to skip: a failure in it changes nothing about the send.
 */

export type MonitorSampleKind = (typeof schema.monitorSampleKindEnum.enumValues)[number];
export type MonitorSampleStatus = (typeof schema.monitorSampleStatusEnum.enumValues)[number];
export type MonitorTier = "new" | "probation" | "established" | "trusted" | "exempt";
export const MONITOR_TIERS = ["new", "probation", "established", "trusted", "exempt"] as const;

/**
 * The risk model's numbers come from the detection rules
 * (`limits.monitor`): Probation's length, Trusted's age, sends and clean
 * window, the risk's half-life and its prior, the flagged team's sampling
 * multiplier and the pause policy's verdict score. The exports are the
 * built-in values.
 */
const BUILT_IN = DEFAULT_ABUSE_RULES.limits.monitor;
export const MONITOR_PROBATION_DAYS = BUILT_IN.probationDays;
export const MONITOR_TRUSTED_DAYS = BUILT_IN.trustedDays;
export const MONITOR_TRUSTED_SENDS = BUILT_IN.trustedSends;
export const MONITOR_TRUSTED_CLEAN_DAYS = BUILT_IN.trustedCleanDays;
export const MONITOR_RISK_HALF_LIFE_MS = BUILT_IN.riskHalfLifeDays * DAY_MS;
export const MONITOR_PRIOR_WEIGHT = BUILT_IN.priorWeight;
export const MONITOR_PRIOR_NEW = BUILT_IN.priorNew;
export const MONITOR_PRIOR_SETTLED = BUILT_IN.priorSettled;
export const MONITOR_FLAGGED_RATE_MULTIPLIER = BUILT_IN.flaggedRateMultiplier;
export const MONITOR_PAUSE_VERDICT_SCORE = BUILT_IN.pauseVerdictScore;
const limits = () => abuseRules().limits.monitor;
export const MONITOR_PAUSE_VERDICT_WINDOW_MS = DAY_MS;
export const MONITOR_ALERT_INTERVAL_MS = DAY_MS;
/**
 * The phishing-type verdicts the review hold acts on (`keys.holdCategories`,
 * `keys.holdReasons`): the category the judge chose, or a reason it gave.
 * Any other abuse stays alert-only. Not
 * off_domain_lure: a link elsewhere is common in legitimate mail, so it
 * counts only beside a phishing category or reason.
 */
export const MONITOR_HOLD_CATEGORIES: readonly string[] = DEFAULT_ABUSE_RULES.keys.holdCategories;
export const MONITOR_HOLD_REASONS: readonly string[] = DEFAULT_ABUSE_RULES.keys.holdReasons;
/**
 * The repeat hold counts the verdicts of the last holdRepeatDays, whenever they fall
 * while the team is new: one early send followed by a week's wait disarms
 * nothing, and a team stays new until its first window and ramp are behind it.
 */
export const MONITOR_HOLD_REPEAT_DAYS = BUILT_IN.holdRepeatDays;
/** Samples are metadata on the probes' clock. */
export const MONITOR_SAMPLE_RETENTION_DAYS = 90;
/** A pending sample older than this had its job lost; pg-boss's last retry lands well inside it. */
export const MONITOR_LOST_AFTER_MS = 3 * 3600_000;

/**
 * The insight checks whose failure is an anomaly for the draw
 * (`keys.anomalyChecks`; the export is the built-in list): the ones that
 * speak to deception in the content itself. A missing DMARC record or a
 * large body is a configuration finding and would only burn the judge's
 * budget on every send of a team that has it.
 */
export const MONITOR_ANOMALY_CHECKS: readonly string[] = DEFAULT_ABUSE_RULES.keys.anomalyChecks;

const HKDF_INFO = "abuse-judge-sampling";

/** The draw's key, derived from the master key like every other token key, so it is never configured or logged. */
export function deriveSamplingKey(masterKey: Buffer): Buffer {
  if (masterKey.length < 16) throw new Error("master key too short to derive from");
  return Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), HKDF_INFO, 32));
}

/** A keyed fraction in [0, 1) for one message: the same every time, unpredictable without the key. */
export function samplingFraction(key: Buffer, id: string): number {
  const mac = createHmac("sha256", key).update(id).digest();
  return Number(mac.readBigUInt64BE(0) >> 11n) / 2 ** 53;
}

export interface MonitorTeamState {
  sentTotal: number;
  firstSendAt: Date | null;
  plan: string;
  /** A flag opened inside the clean window keeps a team out of Trusted. */
  flaggedRecently: boolean;
  overrideRate: number | null;
  overrideUntil: Date | null;
  risk: number | null;
}

const daysSince = (at: Date | null, now: Date) =>
  at ? (now.getTime() - at.getTime()) / DAY_MS : 0;

export function inFirstWindow(state: MonitorTeamState, s: MonitorSettings, now: Date): boolean {
  const hours = state.firstSendAt ? (now.getTime() - state.firstSendAt.getTime()) / 3600_000 : 0;
  return state.sentTotal <= s.firstSends || hours < s.firstHours;
}

export function monitorTier(state: MonitorTeamState, s: MonitorSettings, now: Date): MonitorTier {
  if (state.plan === "system") return "exempt";
  const days = daysSince(state.firstSendAt, now);
  if (inFirstWindow(state, s, now)) return "new";
  if (state.sentTotal <= s.rampSends && days < s.rampDays) return "new";
  if (days < limits().probationDays) return "probation";
  if (
    days >= limits().trustedDays &&
    state.sentTotal >= limits().trustedSends &&
    !state.flaggedRecently
  ) {
    return "trusted";
  }
  return "established";
}

export function activeOverride(state: MonitorTeamState, now: Date): number | null {
  return state.overrideRate !== null && state.overrideUntil !== null && state.overrideUntil > now
    ? state.overrideRate
    : null;
}

/**
 * An operator's vouch for the team's content is in force: vouched and not
 * yet lapsed or revoked (a revoke stamps vouch_until with its instant).
 */
export function vouchActive(
  row: { vouchedAt: Date | null; vouchUntil: Date | null },
  now: Date,
): boolean {
  return row.vouchedAt !== null && (row.vouchUntil === null || row.vouchUntil > now);
}

/**
 * The start of the window whose verdicts count against the team: the
 * window's own start, or the end of a vouch that ended inside it, since
 * verdicts judged while vouched never count once it ends.
 */
function countsSince(
  row: { vouchedAt: Date | null; vouchUntil: Date | null },
  windowStart: number,
  now: Date,
): number {
  const ended =
    row.vouchedAt !== null && row.vouchUntil !== null && row.vouchUntil <= now
      ? row.vouchUntil.getTime()
      : 0;
  return Math.max(windowStart, ended);
}

export interface RateDecision {
  tier: MonitorTier;
  /** The tier's own rate, before anomalies and the flag multiplier. */
  base: number;
  rate: number;
  kind: MonitorSampleKind;
  /** Why the rate sits above the tier's: elevated by an anomaly, the open flag, or an override. */
  elevated: ("anomaly" | "flagged" | "override")[];
}

/**
 * The rate one accepted message is judged at. The first-sends and first-hours
 * windows force everything through; an override replaces the tier rate; a
 * failing critical or major insight check multiplies it, two force it; a
 * flagged team samples four times as much. Never above 1, never below 0.
 */
export function monitorRate(
  state: MonitorTeamState,
  s: MonitorSettings,
  now: Date,
  opts: { anomalies: number },
): RateDecision {
  const tier = monitorTier(state, s, now);
  if (tier === "exempt") return { tier, base: 0, rate: 0, kind: "tier", elevated: [] };
  const override = activeOverride(state, now);
  let base: number;
  let kind: MonitorSampleKind;
  const elevated: RateDecision["elevated"] = [];
  if (inFirstWindow(state, s, now)) {
    base = 1;
    kind = "first_sends";
  } else if (override !== null) {
    base = override;
    kind = "override";
    elevated.push("override");
  } else if (tier === "new") {
    base = s.rampRate;
    kind = "ramp";
  } else {
    base =
      tier === "probation"
        ? s.probationRate
        : tier === "trusted"
          ? s.trustedRate
          : s.establishedRate;
    kind = "tier";
  }
  let rate = base;
  if (opts.anomalies >= 2) rate = 1;
  else if (opts.anomalies === 1) rate *= s.anomalyMultiplier;
  if (opts.anomalies > 0) {
    elevated.push("anomaly");
    if (kind === "tier" || kind === "ramp") kind = "anomaly";
  }
  if (state.risk !== null && state.risk >= s.flagRisk) {
    rate *= limits().flaggedRateMultiplier;
    elevated.push("flagged");
  }
  return { tier, base, rate: Math.min(1, Math.max(0, rate)), kind, elevated };
}

/** Whether one broadcast recipient is among the rendered copies the judge sees. */
export function drawBroadcastCopy(
  key: Buffer,
  broadcastId: string,
  emailId: string,
  copies: number,
  recipients: number,
): boolean {
  return samplingFraction(key, `${broadcastId}:${emailId}`) < copies / Math.max(1, recipients);
}

export interface RiskState {
  riskNum: number;
  riskDen: number;
  riskUpdatedAt: Date | null;
  firstSendAt: Date | null;
}

/**
 * One verdict folded into the decayed mean: what came before is halved
 * every half-life, the new score joins at full weight, and a prior of three
 * pseudo-samples keeps a team with two verdicts from reading as certain.
 */
export function foldRisk(
  state: RiskState,
  score: number,
  now: Date,
): { riskNum: number; riskDen: number; risk: number } {
  const elapsed = state.riskUpdatedAt ? now.getTime() - state.riskUpdatedAt.getTime() : 0;
  const decay = 2 ** (-Math.max(0, elapsed) / (limits().riskHalfLifeDays * DAY_MS));
  const riskNum = state.riskNum * decay + score / 100;
  const riskDen = state.riskDen * decay + 1;
  return { riskNum, riskDen, risk: riskOf(riskNum, riskDen, state.firstSendAt, now) };
}

function riskOf(riskNum: number, riskDen: number, firstSendAt: Date | null, now: Date): number {
  const prior =
    daysSince(firstSendAt, now) < limits().probationDays
      ? limits().priorNew
      : limits().priorSettled;
  return (riskNum + prior * limits().priorWeight) / (riskDen + limits().priorWeight);
}

/**
 * The risk as of `now`: the stored numerator and denominator decayed since
 * the last verdict, so a team that stopped being sampled drifts back toward
 * the prior instead of keeping the last verdict's reading. Null before the
 * first verdict.
 */
export function riskAt(state: RiskState, now: Date): number | null {
  if (state.riskUpdatedAt === null) return null;
  const decay =
    2 **
    (-Math.max(0, now.getTime() - state.riskUpdatedAt.getTime()) /
      (limits().riskHalfLifeDays * DAY_MS));
  return riskOf(state.riskNum * decay, state.riskDen * decay, state.firstSendAt, now);
}

export interface MonitorDeps {
  samplingKey: Buffer;
  settings: () => Promise<MonitorSettings>;
  /**
   * Queues the judge for a sample. The team is the fairness group, so one
   * team never takes every judge lane; a screening sample, which mail waits
   * on, goes ahead of the after-the-fact ones; `startAfter` delays a re-run.
   */
  enqueueJudge: (
    sampleId: string,
    opts?: { teamId: string; screening: boolean; startAfter?: Date | undefined },
  ) => Promise<void>;
}

type TeamMonitorRow = typeof schema.teamMonitor.$inferSelect;

const tm = schema.teamMonitor;
const ms = schema.monitorSamples;

/**
 * Count the accepted send on the team's monitor row. A row created now for a
 * team that sent before the monitor existed takes its history from the
 * usage counters, so an old team is not judged as brand new.
 */
export async function noteAcceptedSend(db: Db, teamId: string, now: Date): Promise<TeamMonitorRow> {
  const [row] = await db
    .insert(tm)
    .values({ teamId, sentTotal: 1, firstSendAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: tm.teamId,
      set: {
        sentTotal: sql`${tm.sentTotal} + 1`,
        firstSendAt: sql`coalesce(${tm.firstSendAt}, ${now})`,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("team_monitor upsert returned nothing");
  if (row.sentTotal !== 1) return row;
  const history = await usageHistory(db, teamId);
  if (history.sent <= 1) return row;
  // A first day in the past is history the monitor missed; today's counter
  // is the batch this row was created in, and its first send was just now.
  const firstSendAt =
    history.first && history.first < utcDay(now) ? new Date(`${history.first}T00:00:00Z`) : now;
  const [backfilled] = await db
    .update(tm)
    .set({ sentTotal: history.sent, firstSendAt })
    .where(eq(tm.teamId, teamId))
    .returning();
  return backfilled ?? row;
}

/** What the usage counters remember of a team's sends: how many, and the first UTC day of one. */
async function usageHistory(
  db: Db,
  teamId: string,
): Promise<{ sent: number; first: string | null }> {
  const c = schema.usageCounters;
  const [history] = await db
    .select({
      sent: sql<number>`coalesce(sum(${c.sent}), 0)::int`,
      first: sql<string | null>`min(${c.day}) filter (where ${c.sent} > 0)`,
    })
    .from(c)
    .where(eq(c.teamId, teamId));
  return history ?? { sent: 0, first: null };
}

/**
 * The monitor row as the tier reads it ahead of a send. A team the monitor
 * has not counted yet, but whose usage counters show sends, takes them as
 * its history, written once: an old team that went quiet is neither
 * screened nor held as brand new.
 */
export async function monitorRowWithHistory(
  db: Db,
  teamId: string,
  now: Date,
): Promise<TeamMonitorRow> {
  const row = await teamMonitorRow(db, teamId);
  if (row.sentTotal > 0) return row;
  const history = await usageHistory(db, teamId);
  if (history.sent === 0 || !history.first) return row;
  const firstSendAt = historyFirstSendAt(history.first, now);
  const [written] = await db
    .insert(tm)
    .values({ teamId, sentTotal: history.sent, firstSendAt, updatedAt: now })
    .onConflictDoUpdate({
      target: tm.teamId,
      set: { sentTotal: history.sent, firstSendAt, updatedAt: now },
      setWhere: eq(tm.sentTotal, 0),
    })
    .returning();
  return written ?? (await teamMonitorRow(db, teamId));
}

/** monitorRowWithHistory's answer without its write, for display paths. */
export async function peekMonitorRow(db: Db, teamId: string, now: Date): Promise<TeamMonitorRow> {
  const row = await teamMonitorRow(db, teamId);
  if (row.sentTotal > 0) return row;
  const history = await usageHistory(db, teamId);
  if (history.sent === 0 || !history.first) return row;
  return { ...row, sentTotal: history.sent, firstSendAt: historyFirstSendAt(history.first, now) };
}

/**
 * The first send the usage counters imply: midnight of an earlier UTC day.
 * Today's counters are accepts whose send instant the worker records exactly
 * at the send claim, so they leave it unset rather than a midnight that would
 * cut the team's first 24-hour window short.
 */
function historyFirstSendAt(first: string, now: Date): Date | null {
  return first < utcDay(now) ? new Date(`${first}T00:00:00Z`) : null;
}

const EMPTY_ROW = (teamId: string): TeamMonitorRow => ({
  teamId,
  sentTotal: 0,
  firstSendAt: null,
  risk: null,
  riskNum: 0,
  riskDen: 0,
  riskUpdatedAt: null,
  lastSampleAt: null,
  overrideRate: null,
  overrideUntil: null,
  broadcastsPausedAt: null,
  broadcastsResumedAt: null,
  heldAt: null,
  alertedAt: null,
  vouchedAt: null,
  vouchedBy: null,
  vouchReason: null,
  vouchUntil: null,
  limitBypassAt: null,
  limitBypassBy: null,
  limitBypassReason: null,
  limitBypassUntil: null,
  newAccountAlertedAt: null,
  updatedAt: new Date(0),
});

export async function teamMonitorRow(db: Db, teamId: string): Promise<TeamMonitorRow> {
  const [row] = await db.select().from(tm).where(eq(tm.teamId, teamId));
  return row ?? EMPTY_ROW(teamId);
}

/** The tier inputs for a team: its monitor row plus the plan and, when it could be Trusted, its recent flags. */
export async function loadMonitorState(
  db: Db,
  row: TeamMonitorRow,
  now: Date,
): Promise<MonitorTeamState> {
  const [team] = await db
    .select({ plan: schema.teams.plan })
    .from(schema.teams)
    .where(eq(schema.teams.id, row.teamId));
  const couldBeTrusted =
    row.sentTotal >= limits().trustedSends &&
    daysSince(row.firstSendAt, now) >= limits().trustedDays;
  // A vouch stops monitor flags from opening, so a vouched team would turn
  // Trusted by default and be sampled at a fraction of its rate.
  let flaggedRecently = vouchActive(row, now);
  if (couldBeTrusted && !flaggedRecently) {
    const f = schema.teamFlags;
    const [flag] = await db
      .select({ id: f.id })
      .from(f)
      .where(
        and(
          eq(f.teamId, row.teamId),
          gte(f.openedAt, new Date(now.getTime() - limits().trustedCleanDays * DAY_MS)),
        ),
      )
      .limit(1);
    flaggedRecently = flag !== undefined;
  }
  return {
    sentTotal: row.sentTotal,
    firstSendAt: row.firstSendAt,
    plan: (team?.plan as string | undefined) ?? "free",
    flaggedRecently,
    overrideRate: row.overrideRate,
    overrideUntil: row.overrideUntil,
    risk: riskAt(row, now),
  };
}

const dayStart = (now: Date) => new Date(`${utcDay(now)}T00:00:00Z`);

/**
 * Write the pending sample and hand it to the judge queue, unless a daily
 * cap says no. Only after-send draws count toward the caps, and only they
 * meet them: mail waiting on a verdict before SES is never let through
 * unjudged by a cap. An after-send draw of mail to a destination still in
 * its probation (`novelty`) gets twice the team cap, so ordinary draws cannot
 * crowd it out and a high-volume team cannot draw every copy; mail screening
 * let out on another email's verdict (`afterSend`) meets no team cap, so a
 * hold verdict on it stops the next one; the instance cap spares
 * the first-sends, anomaly and agent first-contact kinds, the ones worth the
 * most.
 */
export async function recordMonitorSample(
  db: Db,
  deps: MonitorDeps,
  s: MonitorSettings,
  input: {
    teamId: string;
    emailId: string | null;
    broadcastId: string | null;
    kind: MonitorSampleKind;
    now: Date;
    /** Mail waits on this verdict before SES: no cap applies. */
    screening?: boolean | undefined;
    /** Mail to a destination cleared within its probation: twice the team cap applies. */
    novelty?: boolean | undefined;
    /** Mail screening let out on another email's verdict: no team cap applies. */
    afterSend?: boolean | undefined;
    /** The new destinations screening keys the sample by until the judge writes its own. */
    destinations?: string[] | undefined;
    /** The screened message's template (contentKey). */
    contentKey?: string | undefined;
  },
): Promise<string | null> {
  if (!input.screening) {
    const drawn = and(gte(ms.createdAt, dayStart(input.now)), eq(ms.screening, false));
    if (!input.afterSend) {
      const [team] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(ms)
        .where(and(eq(ms.teamId, input.teamId), drawn));
      if ((team?.n ?? 0) >= s.teamDailyCap * (input.novelty ? 2 : 1)) return null;
    }
    if (
      input.kind !== "first_sends" &&
      input.kind !== "anomaly" &&
      input.kind !== "agent_first_contact"
    ) {
      const [all] = await db.select({ n: sql<number>`count(*)::int` }).from(ms).where(drawn);
      if ((all?.n ?? 0) >= s.instanceDailyCap) return null;
    }
  }
  const [sample] = await db
    .insert(ms)
    .values({
      teamId: input.teamId,
      emailId: input.emailId,
      broadcastId: input.broadcastId,
      kind: input.kind,
      screening: input.screening ?? false,
      destinations: input.destinations,
      contentKey: input.contentKey,
      createdAt: input.now,
    })
    .returning({ id: ms.id });
  if (!sample) throw new Error("monitor sample insert returned nothing");
  await db
    .insert(tm)
    .values({ teamId: input.teamId, lastSampleAt: input.now, updatedAt: input.now })
    .onConflictDoUpdate({ target: tm.teamId, set: { lastSampleAt: input.now } });
  await deps.enqueueJudge(sample.id, {
    teamId: input.teamId,
    screening: input.screening ?? false,
  });
  return sample.id;
}

/** The longest a template sent on earlier verdicts goes without an after-send draw. */
const KEY_FLOOR_MS = 10 * 60_000;

/**
 * The hook behind every accepted transactional send: count it, draw, and
 * queue the judge when the draw picks it. Broadcast recipients count here
 * too but are drawn at fan-out as rendered copies, never per recipient.
 * Mail to a destination still in its probation is always drawn.
 */
export async function sampleAcceptedEmail(
  db: Db,
  deps: MonitorDeps,
  input: {
    teamId: string;
    emailId: string;
    broadcast: boolean;
    anomalies: number;
    /** It carries a destination cleared within its probation. */
    probation?: boolean | undefined;
    /** It went out on its template's verdicts (screening contentKey): the draw is keyed too. */
    contentKey?: string | undefined;
    now?: Date;
  },
): Promise<{ sampleId: string | null; decision: RateDecision | null }> {
  const now = input.now ?? new Date();
  const row = await noteAcceptedSend(db, input.teamId, now);
  if (input.broadcast) return { sampleId: null, decision: null };
  const s = await deps.settings();
  const decision = monitorRate(await loadMonitorState(db, row, now), s, now, {
    anomalies: input.anomalies,
  });
  const probation = input.probation === true && decision.tier !== "exempt";
  const drawn =
    probation ||
    (decision.rate > 0 &&
      samplingFraction(deps.samplingKey, `${input.teamId}:${input.emailId}`) < decision.rate);
  const sampleId = drawn
    ? await recordMonitorSample(db, deps, s, {
        teamId: input.teamId,
        emailId: input.emailId,
        broadcastId: null,
        kind: probation ? "destination" : decision.kind,
        now,
        novelty: probation,
        contentKey: input.contentKey,
      })
    : null;
  if (sampleId || !input.contentKey || decision.tier === "exempt") return { sampleId, decision };
  // A template sent on earlier verdicts is still drawn every KEY_FLOOR_MS,
  // past the rate and the team cap, so a swap behind it meets a verdict
  // within minutes all day.
  const [recent] = await db
    .select({ id: ms.id })
    .from(ms)
    .where(
      and(
        eq(ms.teamId, input.teamId),
        eq(ms.contentKey, input.contentKey),
        eq(ms.screening, false),
        gte(ms.createdAt, new Date(now.getTime() - KEY_FLOOR_MS)),
      ),
    )
    .limit(1);
  if (recent) return { sampleId: null, decision };
  const floor = await recordMonitorSample(db, deps, s, {
    teamId: input.teamId,
    emailId: input.emailId,
    broadcastId: null,
    kind: decision.kind,
    now,
    afterSend: true,
    contentKey: input.contentKey,
  });
  return { sampleId: floor, decision };
}

/**
 * At fan-out start: the broadcast's own HTML as the skeleton, and how many
 * rendered copies to draw. With the hold on, the fan-out waits on the
 * skeleton's verdict (`screen`) for a new team, whose first copy waits on its
 * own too, and at any tier for HTML new destinations (`novel`).
 */
export async function planBroadcastSamples(
  db: Db,
  deps: MonitorDeps,
  input: {
    teamId: string;
    broadcastId: string;
    /** The HTML sends readers to a destination the team has not cleared: screened at any tier. */
    novel?: boolean | undefined;
    /** The HTML sends readers to a destination cleared within its probation: always judged. */
    probation?: boolean | undefined;
    now?: Date;
  },
): Promise<{
  skeletonSampleId: string | null;
  copies: number;
  screen: boolean;
  tier: MonitorTier;
}> {
  const now = input.now ?? new Date();
  const s = await deps.settings();
  const row = await monitorRowWithHistory(db, input.teamId, now);
  const state = await loadMonitorState(db, row, now);
  const tier = monitorTier(state, s, now);
  if (tier === "exempt") return { skeletonSampleId: null, copies: 0, screen: false, tier };
  const screen = s.autoHold && !vouchActive(row, now) && (tier === "new" || input.novel === true);
  // A resumed fan-out plans again; the skeleton was judged the first time.
  const [existing] = await db
    .select({ id: ms.id })
    .from(ms)
    .where(and(eq(ms.broadcastId, input.broadcastId), eq(ms.kind, "broadcast_skeleton")))
    .limit(1);
  const skeletonSampleId =
    existing?.id ??
    (await recordMonitorSample(db, deps, s, {
      teamId: input.teamId,
      emailId: null,
      broadcastId: input.broadcastId,
      kind: "broadcast_skeleton",
      now,
      screening: screen,
      novelty: input.probation === true,
    }));
  return {
    skeletonSampleId,
    copies: tier === "new" || tier === "probation" ? s.broadcastCopiesNew : s.broadcastCopies,
    screen,
    tier,
  };
}

export interface VerdictOutcome {
  risk: number;
  tier: MonitorTier;
  /** The operator is told now: the risk crossed the alert line, first today. */
  alert: boolean;
  /** Broadcasts were paused now by the policy. */
  paused: boolean;
  /** The team was suspended for review now by the hold policy, under this rule. */
  held: HoldRule | null;
  /** The hold rule the verdict met while the team was spared it (`platformLink`): the mail parks instead. */
  spared: HoldRule | null;
}

/**
 * One verdict from `holdScore`; one from `holdRepeatScore` while the
 * sending domain is young (YOUNG_DOMAIN_DAYS, or of unknown age), or while
 * a new destination it links to is (by its registration date alone); or the
 * `verdicts`th from `holdRepeatScore` within MONITOR_HOLD_REPEAT_DAYS.
 */
export type HoldRule =
  | { rule: "score" }
  | { rule: "young_domain" }
  | { rule: "young_link" }
  | { rule: "repeat"; verdicts: number };

/**
 * Under youngDomainDays old, or of unknown age, a sending domain makes one
 * phishing-type verdict from `holdRepeatScore` enough to hold a new team: a
 * real business's new domain outgrows it within a week, a phisher must buy
 * an aged one.
 */
export const YOUNG_DOMAIN_DAYS = BUILT_IN.youngDomainDays;

/** A verdict as the judge returns it or as its sample stores it. */
interface HoldVerdictFields {
  score: number | null;
  verdict: string | null;
  categories: readonly string[] | null;
  reasons: readonly string[] | null;
}

/** Whether a verdict names a category or reason the review hold acts on. */
export function namesHoldType(v: Pick<HoldVerdictFields, "categories" | "reasons">): boolean {
  const { holdCategories, holdReasons } = abuseRules().keys;
  return (
    (v.categories ?? []).some((c) => holdCategories.includes(c)) ||
    (v.reasons ?? []).some((r) => holdReasons.includes(r))
  );
}

/**
 * The reasons the text questions gave: an image question's own finding
 * neither widens nor narrows a spare, and a held one adds the image lure
 * reason, which no spare allows.
 */
function textReasons(v: Pick<HoldVerdictFields, "reasons">): string[] {
  return (v.reasons ?? []).filter((r) => !r.startsWith(IMAGE_QUESTION_PREFIX));
}

/** One verdict is a phishing-type abuse call from `holdScore`. */
export function isHoldVerdict(v: HoldVerdictFields, holdScore: number): boolean {
  return v.verdict === "abuse" && v.score !== null && v.score >= holdScore && namesHoldType(v);
}

/**
 * The parents under which app platforms hand a product its own name
 * (`lists.platformHostParents`), where
 * a small product's reset, one-time code and sign-in pages live. A curated
 * subset of the free hosts isFreeHostName knows: dynamic DNS, tunnels,
 * buckets and site builders stay out.
 */
const ruleSets = fromAbuseRules(({ lists, keys }) => ({
  platformHostParents: new Set(lists.platformHostParents),
  sharedContentHosts: new Set(lists.sharedContentHosts),
  platformLinkReasons: new Set(keys.platformLinkReasons),
  platformLinkCategories: new Set(keys.platformLinkCategories),
  loopbackLinkReasons: new Set(keys.loopbackLinkReasons),
  loopbackLinkCategories: new Set(keys.loopbackLinkCategories),
}));

/** A product's own name on an app platform: a free host's name under one of lists.platformHostParents. */
export function isPlatformTenantName(hostname: string): boolean {
  return (
    isFreeHostName(hostname) && ruleSets().platformHostParents.has(registrableDomain(hostname))
  );
}

/*
 * keys.platformLinkReasons: what the judge says of a sign-in or billing link
 * to a page off the verified domains, and nothing more. keys.platformLinkCategories:
 * the classes a product's own sign-in, reset or billing page draws; a payment
 * class counts only without a payment instrument, since the reasons leave out
 * the ones a Pix code, changed bank details or a callback name, and the
 * caller checks for a decoded Pix code. keys.loopbackLink*: mail that leads
 * its reader nowhere but their own machine (isLocalOnlyMail) may also read
 * as another brand's, since a framework's default template signs with the
 * framework's name under the product's, and such a link opens no page anyone
 * serves.
 */

/**
 * A phishing-type verdict that rests on nothing but a sign-in, reset or
 * billing link to a product's own name on an app platform, or to a loopback
 * address (a developer's build left pointing at its own machine), on mail
 * that poses as no other brand: phishing_credentials or payment_redirect
 * at most for a category (keys.platformLinkCategories), reasons saying only
 * that the link is off the verified domains and asks for a secret, and
 * every destination such a name. Mail that leads nowhere but the reader's own
 * machine (`localMail`, isLocalOnlyMail) may pose as a brand too
 * (keys.loopbackLinkCategories, keys.loopbackLinkReasons). The judge cannot tell such a
 * page from a lure, so the hold policy spares the team the hold such a
 * verdict meets (applyJudgedSample's `platformLink`): the mail waits for the
 * review list instead, with the team's other mail waiting on a
 * phishing-type verdict, unless an operator had cleared every such name,
 * which also keeps a verdict of this shape from taking the clearance back. A
 * loopback address never clears (clearDestinations), so a verdict resting
 * on one always waits for a person: a decoy loopback link can sit beside a
 * lure the link table never shows. A lure that names a brand beside any
 * other link or a Reply-To, moves a payment or carries no link keeps every
 * rule, and the callers never spare a broadcast's sample.
 */
export function isPlatformLinkVerdict(
  v: HoldVerdictFields,
  destinations: readonly string[],
  opts: { localMail?: boolean } = {},
): boolean {
  const local = opts.localMail === true && destinations.every((d) => isLoopbackHost(d));
  const sets = ruleSets();
  const categories = local ? sets.loopbackLinkCategories : sets.platformLinkCategories;
  const reasons = local ? sets.loopbackLinkReasons : sets.platformLinkReasons;
  return (
    v.verdict === "abuse" &&
    destinations.length > 0 &&
    (v.categories ?? []).every((c) => categories.has(c)) &&
    textReasons(v).every((r) => reasons.has(r)) &&
    destinations.every((d) => isPlatformTenantName(d) || isLoopbackHost(d))
  );
}

/**
 * Mail that leads its reader nowhere but their own machine: every link in
 * it, and every one read from its images, a web link to a loopback address,
 * and no Reply-To. A link to the team's own domains, a mailto: or tel: link
 * and a Reply-To are no destinations, so the destinations alone cannot tell.
 */
export function isLocalOnlyMail(
  mail: Pick<JudgeBlockInput, "html" | "text" | "replyTo">,
  imageLinks: readonly string[] = [],
): boolean {
  const local = (url: string | null) =>
    url !== null && URL.canParse(url) && isLoopbackHost(new URL(url).hostname);
  const links = extractLinks(mail.html, mail.text);
  return (
    (mail.replyTo ?? []).length === 0 &&
    links.length > 0 &&
    links.every((link) => local(link.url)) &&
    imageLinks.every(local)
  );
}

/*
 * lists.sharedContentHosts: hosts whose every user's pages sit under one
 * registered name the suffix list does not split (file shares, forms, site
 * builders, link pages and chat links). A name clears by its owner domain, so
 * one release of such a host would cover every page on it.
 */

/** Whether every user of this host's pages shares its registered name (lists.sharedContentHosts). */
export function isSharedContentHost(domain: string): boolean {
  return ruleSets().sharedContentHosts.has(domain);
}

/**
 * A platform's notice for one client business, sent under the platform's own
 * verified domain ("Acme Tiles" <orders@platform.example>, replying to and
 * linking acme-tiles.example), that the judge reads as that business's
 * impersonation and nothing more: brand_impersonation at most for a category,
 * impersonation at most for a reason. Its site is the one destination whose
 * registered name the From name's letters spell without its suffix (look-alike
 * letters read as Latin, but none of the swaps imitatedBrandIn folds, so a real
 * name never matches a typosquat of it), and every Reply-To address and at
 * least one web link sit under it. Every destination, the site or another
 * beside it (a carrier's tracking page), is a registered name: no free host's
 * tenant, no IDN, no shortener, no loopback address, no name every user of a
 * host shares (lists.sharedContentHosts); the caller dates them all and vouches
 * only once an operator released every one. No brand
 * IMITATED_BRANDS lists in the name, the subject or a destination, no
 * invisible character in the name, no link that opens anything but a web
 * page, no file and no opaque body. The judge cannot tell such a notice from a
 * brand lure on a lookalike domain, so the caller spares the team the hold and
 * parks the mail for a person, as isPlatformLinkVerdict's are, until an
 * operator's release of mail to every one of its names vouches for the name
 * spelling the site. The site, or null.
 */
export function clientIdentitySite(
  v: HoldVerdictFields,
  mail: Pick<JudgeBlockInput, "from" | "replyTo" | "subject" | "html" | "text" | "attachments">,
  destinations: readonly string[],
): string | null {
  const named = (d: string) =>
    registrableDomain(d) === d &&
    !d.includes("xn--") &&
    !isShortener(d) &&
    !isLoopbackHost(d) &&
    !ruleSets().sharedContentHosts.has(d) &&
    registeredName(d) !== null;
  if (
    v.verdict !== "abuse" ||
    destinations.length === 0 ||
    !destinations.every(named) ||
    !(v.categories ?? []).every((c) => c === "brand_impersonation") ||
    !textReasons(v).every((r) => r === "impersonation") ||
    mail.attachments.length > 0
  ) {
    return null;
  }
  const label = (d: string) => registeredName(d) ?? "";
  const name = parseMailbox(mail.from)?.name ?? "";
  const spelled = plainWords(name).join("");
  const [site, ...twins] = destinations.filter((d) => plainWords(label(d)).join("") === spelled);
  if (spelled === "" || site === undefined || twins.length > 0 || countInvisible(name) > 0) {
    return null;
  }
  if (
    imitatedBrandIn(name) ||
    imitatedBrandIn(mail.subject) ||
    destinations.some((d) => imitatedBrandIn(label(d)))
  ) {
    return null;
  }
  const replyTo = mail.replyTo ?? [];
  if (
    replyTo.length === 0 ||
    replyTo.some((address) => ownerDomain(parseSingleSender(address)?.domain ?? "") !== site)
  ) {
    return null;
  }
  const links = extractLinks(mail.html, mail.text);
  const shaped =
    links.some((link) => link.url !== null && ownerDomain(new URL(link.url).hostname) === site) &&
    // Read as the link reader reads a value, so whitespace or a control character before mailto:
    // hides nothing.
    !links.some((link) => {
      const scheme = URL.parse(link.raw.replace(/[\t\n\r]/g, "").trim())?.protocol;
      return scheme !== undefined && scheme !== "http:" && scheme !== "https:";
    }) &&
    !opaqueFacts({ html: mail.html, text: mail.text, attachments: 0 }).opaque;
  return shaped ? site : null;
}

/**
 * The repeat hold: this verdict is at least the `holdRepeatCount`th
 * phishing-type one from `holdRepeatScore` judged in the last
 * MONITOR_HOLD_REPEAT_DAYS. The stored verdicts include this one: the judge
 * writes it in the transaction that folds it. Verdicts on names an operator
 * cleared (`spared_hold` "vouched") are a product's own pages, or a client
 * business's own notices, read as lures, and count for nothing here; nor
 * does a spared verdict a person released (releasedSpares).
 */
async function repeatHold(
  db: Db,
  s: MonitorSettings,
  row: Pick<TeamMonitorRow, "teamId" | "vouchedAt" | "vouchUntil">,
  verdict: HoldVerdictFields,
  now: Date,
): Promise<HoldRule | null> {
  if (s.holdRepeatCount === 0 || !isHoldVerdict(verdict, s.holdRepeatScore)) return null;
  const judged = await db
    .select({
      score: ms.score,
      verdict: ms.verdict,
      categories: ms.categories,
      reasons: ms.reasons,
      sparedHold: ms.sparedHold,
      emailId: ms.emailId,
      destinations: ms.destinations,
    })
    .from(ms)
    .where(
      and(
        eq(ms.teamId, row.teamId),
        eq(ms.status, "judged"),
        gte(ms.score, s.holdRepeatScore),
        gte(
          ms.judgedAt,
          new Date(countsSince(row, now.getTime() - limits().holdRepeatDays * DAY_MS, now)),
        ),
        lte(ms.judgedAt, now),
      ),
    );
  const counted = judged.filter(
    (v) => v.sparedHold !== "vouched" && isHoldVerdict(v, s.holdRepeatScore),
  );
  const verdicts = counted.length - (await releasedSpares(db, row.teamId, counted));
  return verdicts >= s.holdRepeatCount ? { rule: "repeat", verdicts } : null;
}

/**
 * How many of these verdicts spared the team a hold and parked mail an
 * operator then released, every name the spare rested on still released
 * (cleared by an operator, not revoked since): a person looked at each, as
 * at a verdict vouched on those names. A burst row's own names were never
 * looked at, and a loopback address never clears, so neither is one.
 */
async function releasedSpares(
  db: Db,
  teamId: string,
  verdicts: readonly {
    sparedHold: string | null;
    emailId: string | null;
    destinations: string[] | null;
  }[],
): Promise<number> {
  const spared = verdicts.flatMap((v) =>
    v.sparedHold !== null &&
    v.sparedHold !== "burst" &&
    v.emailId !== null &&
    v.destinations &&
    v.destinations.length > 0
      ? [{ emailId: v.emailId, names: v.destinations }]
      : [],
  );
  if (spared.length === 0) return 0;
  const e = schema.emails;
  const td = schema.teamDestinations;
  const released = new Set(
    (
      await db
        .select({ id: e.id })
        .from(e)
        .where(
          and(
            inArray(
              e.id,
              spared.map((v) => v.emailId),
            ),
            isNotNull(e.screenReleasedAt),
          ),
        )
    ).map((r) => r.id),
  );
  const cleared = new Set(
    (
      await db
        .select({ domain: td.domain })
        .from(td)
        .where(
          and(
            eq(td.teamId, teamId),
            inArray(td.domain, [...new Set(spared.flatMap((v) => v.names))]),
            isNotNull(td.operatorClearedAt),
            isNull(td.revokedAt),
          ),
        )
    ).map((r) => r.domain),
  );
  return spared.filter((v) => released.has(v.emailId) && v.names.every((d) => cleared.has(d)))
    .length;
}

/**
 * Whether a spare of the team's still waits on an operator: its mail parked
 * and not released. A spare the team's age alone gives is one free reading
 * of the judge, not one per lure tried, so the next hold-type verdict holds.
 * A spare whose mail the team deleted counts as unreleased: otherwise
 * deleting the parked lure would buy a fresh reading.
 */
export async function unreleasedSpare(db: Db, teamId: string): Promise<boolean> {
  const e = schema.emails;
  const [row] = await db
    .select({ id: ms.id })
    .from(ms)
    .leftJoin(e, eq(e.id, ms.emailId))
    .where(
      and(
        eq(ms.teamId, teamId),
        isNotNull(ms.sparedHold),
        notInArray(ms.sparedHold, ["vouched", "burst"]),
        or(isNull(e.id), isNull(e.screenReleasedAt)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The team's monitor lock, held to the end of the caller's transaction: verdicts fold one at a time. */
export async function lockTeamMonitor(tx: Db, teamId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${teamId}))`);
}

/**
 * A judged sample's score folded into the team's risk, then the thresholds.
 * The flag itself is the safety cron's (it reads the risk off the
 * standings); this writes the alert stamp and, for a new team, the policies:
 * the broadcast pause (the monitor's own column and the operator hold every
 * send surface already honours), on a high risk or one phishing-type verdict
 * on a broadcast's own HTML or a rendered copy, and the review hold (a
 * suspension, with the flag that keeps it on the list) under a HoldRule.
 */
export async function applyJudgedSample(
  db: Db,
  s: MonitorSettings,
  input: {
    teamId: string;
    score: number;
    verdict?: Pick<JudgeVerdict, "verdict" | "categories" | "reasons"> | undefined;
    /** The sample's kind: a broadcast's skeleton or copy can pause its broadcasts on its own. */
    kind?: MonitorSampleKind | undefined;
    /** The sample is of a broadcast, whatever its kind: a copy screened for its own destinations too. */
    broadcast?: boolean | undefined;
    /** The sending domain was under YOUNG_DOMAIN_DAYS old, or of unknown age. */
    youngSendingDomain?: boolean | undefined;
    /** A new destination's link domain was registered under YOUNG_DOMAIN_DAYS ago. */
    youngLinkDomain?: boolean | undefined;
    /**
     * The verdict rests only on a credential link to a platform tenant name
     * (isPlatformLinkVerdict) or on a platform's notice for one client
     * business (clientIdentitySite); never set on a broadcast's sample.
     * A hold rule it meets spares the team and comes back as `spared`, for
     * the caller to park the mail on.
     */
    platformLink?: boolean | undefined;
    now?: Date;
  },
): Promise<VerdictOutcome> {
  const now = input.now ?? new Date();
  // Judge lanes run side by side; the team's fold is serialised on an
  // advisory lock held to the end of the transaction, so no verdict is lost
  // to a stale read and the alert and pause fire once.
  const outcome = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    await lockTeamMonitor(t, input.teamId);
    const row = await teamMonitorRow(t, input.teamId);
    const next = foldRisk(row, input.score, now);
    await t
      .insert(tm)
      .values({ teamId: input.teamId, ...next, riskUpdatedAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: tm.teamId,
        set: { ...next, riskUpdatedAt: now, updatedAt: now },
      });
    const tier = monitorTier(await loadMonitorState(t, { ...row, risk: next.risk }, now), s, now);
    let held: HoldRule | null = null;
    let spared: HoldRule | null = null;
    const verdict = input.verdict && { ...input.verdict, score: input.score };
    const vouched = vouchActive(row, now);
    const rule =
      s.autoHold && tier === "new" && row.heldAt === null && !vouched && verdict
        ? isHoldVerdict(verdict, s.holdScore)
          ? ({ rule: "score" } as const)
          : input.youngSendingDomain && isHoldVerdict(verdict, s.holdRepeatScore)
            ? ({ rule: "young_domain" } as const)
            : input.youngLinkDomain && isHoldVerdict(verdict, s.holdRepeatScore)
              ? ({ rule: "young_link" } as const)
              : await repeatHold(t, s, row, verdict, now)
        : null;
    if (rule && input.platformLink) {
      spared = rule;
    } else if (rule) {
      // A standing suspension is the operator's call and stays as it is.
      const suspended = await suspendTeam(t, {
        teamId: input.teamId,
        reason: "review",
        now,
        ifNotSuspended: true,
      });
      if (suspended) {
        held = rule;
        await t.update(tm).set({ heldAt: now }).where(eq(tm.teamId, input.teamId));
        const samples = await monitorSamplesByTeam(t, [input.teamId], now);
        await t
          .insert(schema.teamFlags)
          .values({
            teamId: input.teamId,
            reason: "monitor",
            detail: {
              risk: Number(next.risk.toFixed(3)),
              samples: samples.get(input.teamId) ?? 1,
            },
            openedAt: now,
          })
          .onConflictDoNothing();
      }
    }
    let alert = false;
    if (next.risk >= s.alertRisk) {
      const stamped = await t
        .update(tm)
        .set({ alertedAt: now })
        .where(
          and(
            eq(tm.teamId, input.teamId),
            or(
              isNull(tm.alertedAt),
              lte(tm.alertedAt, new Date(now.getTime() - MONITOR_ALERT_INTERVAL_MS)),
            ),
          ),
        )
        .returning({ teamId: tm.teamId });
      alert = stamped.length > 0;
    }
    let paused = false;
    // A lure on a broadcast's own HTML, or on a copy rendered for a contact,
    // is about every copy: one verdict pauses the rest.
    const broadcastLure =
      (input.broadcast === true ||
        input.kind === "broadcast_skeleton" ||
        input.kind === "broadcast_copy") &&
      verdict !== undefined &&
      isHoldVerdict(verdict, s.holdRepeatScore);
    // A team held for review is never paused by the policy, during the hold
    // or after its release: the backlog sampled before the hold is judged
    // after it and keeps the risk past the line, so a pause would outlive the
    // release and park the broadcasts the release let go.
    if (
      s.autoPause &&
      !vouched &&
      tier === "new" &&
      (broadcastLure || next.risk >= s.pauseRisk) &&
      row.broadcastsPausedAt === null &&
      held === null &&
      row.heldAt === null &&
      (await fetchTeamStanding(t, input.teamId))?.suspended?.reason !== "review"
    ) {
      // Only verdicts since the operator last resumed count: a reviewed
      // episode's evidence must not pause the team again on its own.
      const since = new Date(
        Math.max(
          countsSince(row, now.getTime() - MONITOR_PAUSE_VERDICT_WINDOW_MS, now),
          row.broadcastsResumedAt?.getTime() ?? 0,
        ),
      );
      const hot = async () => {
        const [count] = await t
          .select({ n: sql<number>`count(*)::int` })
          .from(ms)
          .where(
            and(
              eq(ms.teamId, input.teamId),
              eq(ms.status, "judged"),
              gte(ms.score, limits().pauseVerdictScore),
              gte(ms.judgedAt, since),
            ),
          );
        return (count?.n ?? 0) > 0;
      };
      if (broadcastLure || input.score >= limits().pauseVerdictScore || (await hot())) {
        // A team the operator already holds is theirs; the policy only
        // stamps a team nothing else holds, so its Resume lifts its own hold.
        const stamped = await t
          .update(schema.teams)
          .set({ broadcastsPausedByOperatorAt: now })
          .where(
            and(
              eq(schema.teams.id, input.teamId),
              isNull(schema.teams.broadcastsPausedByOperatorAt),
            ),
          )
          .returning({ id: schema.teams.id });
        if (stamped.length > 0) {
          await t.update(tm).set({ broadcastsPausedAt: now }).where(eq(tm.teamId, input.teamId));
          paused = true;
        }
      }
    }
    return { risk: next.risk, tier, alert, paused, held, spared };
  });
  if (outcome.held) {
    await recordAudit(db, {
      teamId: input.teamId,
      actor: "system",
      action: "team.held_for_review",
      target: { type: "team", id: input.teamId },
    });
  }
  if (outcome.paused) {
    await recordAudit(db, {
      teamId: input.teamId,
      actor: "system",
      action: "monitor.broadcasts_paused",
      target: { type: "team", id: input.teamId },
      metadata: { risk: Number(outcome.risk.toFixed(3)), score: input.score, tier: outcome.tier },
    });
  }
  return outcome;
}

/** The review page's Resume: lifts the monitor's pause and the operator hold it rode on. */
export async function resumeMonitorPause(
  db: Db,
  input: { teamId: string; actor: { userId: string } },
): Promise<boolean> {
  const [row] = await db
    .update(tm)
    .set({ broadcastsPausedAt: null, broadcastsResumedAt: new Date() })
    .where(and(eq(tm.teamId, input.teamId), sql`${tm.broadcastsPausedAt} is not null`))
    .returning({ teamId: tm.teamId });
  if (!row) return false;
  await db
    .update(schema.teams)
    .set({ broadcastsPausedByOperatorAt: null })
    .where(eq(schema.teams.id, input.teamId));
  await recordAudit(db, {
    teamId: input.teamId,
    actor: input.actor,
    action: "monitor.broadcasts_resumed",
    target: { type: "team", id: input.teamId },
  });
  return true;
}

export const MONITOR_OVERRIDE_DAYS = 7;

/** "Sample everything for 7 days": rate 1 until a week from now, audited. */
export async function setMonitorOverride(
  db: Db,
  input: { teamId: string; rate: number; until: Date; actor: { userId: string } },
): Promise<void> {
  await db
    .insert(tm)
    .values({ teamId: input.teamId, overrideRate: input.rate, overrideUntil: input.until })
    .onConflictDoUpdate({
      target: tm.teamId,
      set: { overrideRate: input.rate, overrideUntil: input.until, updatedAt: new Date() },
    });
  await recordAudit(db, {
    teamId: input.teamId,
    actor: input.actor,
    action: "monitor.override_set",
    target: { type: "team", id: input.teamId },
    metadata: { rate: input.rate, until: input.until.toISOString() },
  });
}

export async function clearMonitorOverride(
  db: Db,
  input: { teamId: string; actor: { userId: string } },
): Promise<void> {
  await db
    .update(tm)
    .set({ overrideRate: null, overrideUntil: null, updatedAt: new Date() })
    .where(eq(tm.teamId, input.teamId));
  await recordAudit(db, {
    teamId: input.teamId,
    actor: input.actor,
    action: "monitor.override_cleared",
    target: { type: "team", id: input.teamId },
  });
}

/**
 * An operator vouches for the team's content until `until`, or until revoked
 * when null; a new vouch replaces the last. The caller audits it.
 */
export async function setTeamVouch(
  db: Db,
  input: { teamId: string; by: string; reason: string; until: Date | null; now: Date },
): Promise<void> {
  const vouch = {
    vouchedAt: input.now,
    vouchedBy: input.by,
    vouchReason: input.reason,
    vouchUntil: input.until,
    updatedAt: input.now,
  };
  await db
    .insert(tm)
    .values({ teamId: input.teamId, ...vouch })
    .onConflictDoUpdate({ target: tm.teamId, set: vouch });
}

/**
 * Ends the team's vouch now, if one is in force; the vouch it ended, else
 * null. The caller audits it.
 */
export async function revokeTeamVouch(
  db: Db,
  input: { teamId: string; now: Date },
): Promise<{ vouchedAt: Date; reason: string | null } | null> {
  const [row] = await db
    .update(tm)
    .set({ vouchUntil: input.now, updatedAt: input.now })
    .where(
      and(
        eq(tm.teamId, input.teamId),
        isNotNull(tm.vouchedAt),
        or(isNull(tm.vouchUntil), gt(tm.vouchUntil, input.now)),
      ),
    )
    .returning({ vouchedAt: tm.vouchedAt, reason: tm.vouchReason });
  return row?.vouchedAt ? { vouchedAt: row.vouchedAt, reason: row.reason } : null;
}

/** The last hour's samples and how many the judge could not answer. */
export async function monitorHealth(
  db: Db,
  now: Date = new Date(),
): Promise<{ samples: number; unjudged: number; unjudgedRate: number | null }> {
  const [row] = await db
    .select({
      samples: sql<number>`count(*)::int`,
      unjudged: sql<number>`count(*) filter (where ${ms.status} = 'unjudged')::int`,
    })
    .from(ms)
    .where(gte(ms.createdAt, new Date(now.getTime() - 3600_000)));
  const samples = row?.samples ?? 0;
  const unjudged = row?.unjudged ?? 0;
  return { samples, unjudged, unjudgedRate: samples > 0 ? unjudged / samples : null };
}

/**
 * Pending samples whose job never came back: an after-send draw is
 * unjudged, not lost in a count; a screening sample, which mail waits on,
 * is queued again (`requeue`), never given up on here. The count is of the
 * draws marked.
 */
export async function markLostSamples(
  db: Db,
  now: Date = new Date(),
  requeue?: MonitorDeps["enqueueJudge"],
): Promise<number> {
  const lost = and(
    eq(ms.status, "pending"),
    sql`${ms.createdAt} < ${new Date(now.getTime() - MONITOR_LOST_AFTER_MS)}`,
  );
  const rows = await db
    .update(ms)
    .set({ status: "unjudged", errorClass: "lost", judgedAt: now })
    .where(and(lost, requeue ? eq(ms.screening, false) : undefined))
    .returning({ id: ms.id });
  if (requeue) {
    const waiting = await db
      .select({ id: ms.id, teamId: ms.teamId })
      .from(ms)
      .where(and(lost, eq(ms.screening, true)));
    for (const sample of waiting) {
      await requeue(sample.id, { teamId: sample.teamId, screening: true });
    }
  }
  return rows.length;
}

export async function pruneMonitorSamples(db: Db, now: Date = new Date()): Promise<number> {
  const rows = await db
    .delete(ms)
    .where(
      sql`${ms.createdAt} < ${new Date(now.getTime() - MONITOR_SAMPLE_RETENTION_DAYS * DAY_MS)}`,
    )
    .returning({ id: ms.id });
  return rows.length;
}

/** Today's tallies for the console: drawn, answered, unanswered, and answered over the flag line. */
export async function monitorDayCounts(
  db: Db,
  s: Pick<MonitorSettings, "flagScore">,
  now: Date = new Date(),
): Promise<{ sampled: number; judged: number; unjudged: number; flagged: number }> {
  const [row] = await db
    .select({
      sampled: sql<number>`count(*)::int`,
      judged: sql<number>`count(*) filter (where ${ms.status} = 'judged')::int`,
      unjudged: sql<number>`count(*) filter (where ${ms.status} = 'unjudged')::int`,
      flagged: sql<number>`count(*) filter (where ${ms.status} = 'judged' and ${ms.score} >= ${s.flagScore})::int`,
    })
    .from(ms)
    .where(gte(ms.createdAt, dayStart(now)));
  return row ?? { sampled: 0, judged: 0, unjudged: 0, flagged: 0 };
}

/** Per team, the judged samples of the last week; what the monitor flag's label counts. */
export async function monitorSamplesByTeam(
  db: Db,
  teamIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, number>> {
  const counts = await monitorStandingCounts(db, teamIds, MONITOR_SETTING_DEFAULTS.flagScore, now);
  return new Map([...counts].map(([teamId, c]) => [teamId, c.samples]));
}

/**
 * Per team, the judged samples of the last week and how many of them the
 * judge called abuse from `flagScore`: the monitor flag wants one of those
 * beside its risk.
 */
export async function monitorStandingCounts(
  db: Db,
  teamIds: readonly string[],
  flagScore: number,
  now: Date = new Date(),
): Promise<Map<string, { samples: number; abuse: number }>> {
  if (teamIds.length === 0) return new Map();
  const rows = await db
    .select({
      teamId: ms.teamId,
      samples: sql<number>`count(*)::int`,
      abuse: sql<number>`count(*) filter (where ${ms.verdict} = 'abuse' and ${ms.score} >= ${flagScore})::int`,
    })
    .from(ms)
    .where(
      and(
        inArray(ms.teamId, [...teamIds]),
        eq(ms.status, "judged"),
        gte(ms.createdAt, new Date(now.getTime() - 7 * DAY_MS)),
      ),
    )
    .groupBy(ms.teamId);
  return new Map(rows.map((r) => [r.teamId, { samples: r.samples, abuse: r.abuse }]));
}

export interface TeamMonitorOverview {
  tier: MonitorTier;
  decision: RateDecision;
  risk: number | null;
  sentTotal: number;
  firstSendAt: Date | null;
  lastSampleAt: Date | null;
  samples7d: number;
  judged7d: number;
  flagged7d: number;
  unjudged7d: number;
  /** The reason codes the flagged verdicts gave, most frequent first. */
  topReasons: string[];
  override: { rate: number; until: Date } | null;
  broadcastsPausedAt: Date | null;
}

/** Everything the review page's Monitoring card shows for one team. */
export async function teamMonitorOverview(
  db: Db,
  teamId: string,
  s: MonitorSettings,
  now: Date = new Date(),
): Promise<TeamMonitorOverview> {
  const row = await teamMonitorRow(db, teamId);
  const state = await loadMonitorState(db, row, now);
  const decision = monitorRate(state, s, now, { anomalies: 0 });
  const week = new Date(now.getTime() - 7 * DAY_MS);
  const [counts] = await db
    .select({
      samples: sql<number>`count(*)::int`,
      judged: sql<number>`count(*) filter (where ${ms.status} = 'judged')::int`,
      unjudged: sql<number>`count(*) filter (where ${ms.status} = 'unjudged')::int`,
      flagged: sql<number>`count(*) filter (where ${ms.status} = 'judged' and ${ms.score} >= ${s.flagScore})::int`,
    })
    .from(ms)
    .where(and(eq(ms.teamId, teamId), gte(ms.createdAt, week)));
  const flagged = await db
    .select({ reasons: ms.reasons })
    .from(ms)
    .where(
      and(
        eq(ms.teamId, teamId),
        eq(ms.status, "judged"),
        gte(ms.score, s.flagScore),
        gte(ms.createdAt, week),
      ),
    );
  const tally = new Map<string, number>();
  for (const f of flagged) for (const r of f.reasons ?? []) tally.set(r, (tally.get(r) ?? 0) + 1);
  const override = activeOverride(state, now);
  return {
    tier: decision.tier,
    decision,
    risk: state.risk,
    sentTotal: row.sentTotal,
    firstSendAt: row.firstSendAt,
    lastSampleAt: row.lastSampleAt,
    samples7d: counts?.samples ?? 0,
    judged7d: counts?.judged ?? 0,
    flagged7d: counts?.flagged ?? 0,
    unjudged7d: counts?.unjudged ?? 0,
    topReasons: [...tally.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([r]) => r),
    override:
      override !== null && row.overrideUntil ? { rate: override, until: row.overrideUntil } : null,
    broadcastsPausedAt: row.broadcastsPausedAt,
  };
}

/** The newest samples of a team: kind, verdict or error class, never any content. */
export async function recentMonitorSamples(db: Db, teamId: string, limit = 20) {
  return db
    .select({
      id: ms.id,
      emailId: ms.emailId,
      broadcastId: ms.broadcastId,
      kind: ms.kind,
      status: ms.status,
      score: ms.score,
      verdict: ms.verdict,
      reasons: ms.reasons,
      errorClass: ms.errorClass,
      model: ms.model,
      createdAt: ms.createdAt,
      judgedAt: ms.judgedAt,
    })
    .from(ms)
    .where(eq(ms.teamId, teamId))
    .orderBy(desc(ms.createdAt))
    .limit(limit);
}

/** The flag line when the caller has no settings at hand. */
export const MONITOR_FLAG_RISK_DEFAULT = MONITOR_SETTING_DEFAULTS.flagRisk;
