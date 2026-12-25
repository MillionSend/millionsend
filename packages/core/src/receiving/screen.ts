import type { AbuseJudgeConfig } from "@millionsend/config";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import type { InboxJudgeRecord } from "@millionsend/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { buildInboundJudgeBlock } from "../abuse-judge/inbound.js";
import type { MediaFindings } from "../abuse-judge/media.js";
import {
  type AbuseJudge,
  type InboundJudgeVerdict,
  judgeErrorClass,
} from "../abuse-judge/types.js";
import { createTypesafeJudge } from "../abuse-judge/typesafe.js";
import { abuseRules } from "../abuse-rules.js";
import type { Keyring } from "../crypto/keyring.js";
import { resultRows } from "../driver-result.js";
import {
  HUMAN_JUDGE_SHARE,
  INBOUND_JUDGE_PER_INBOX_DAILY,
  INBOUND_QUARANTINE_SCORE,
} from "../inboxes/limits.js";
import type { InboxKind, InboxWarning, SenderTrust } from "../inboxes/types.js";
import type { MonitorSettings } from "../monitor-settings.js";
import { SCREEN_JUDGE_TIMEOUT_MS } from "../screening.js";
import { routableAddress } from "../sender-address.js";
import { utcDay } from "../utc-day.js";
import {
  openReceivedRaw,
  parseReceivedMetadata,
  type ReceivedEmailRow,
  type ReceivedMetadata,
} from "./message.js";

/** The first wait after a throttle; each retry doubles it. */
const THROTTLE_BACKOFF_MS = 1_000;

class CapsSpent extends Error {}

/**
 * Spends one judged message of the team's day, the instance's day and the
 * inbox's day, all or nothing. The instance cap is soft (concurrent jobs can
 * pass it by a few), as the outbound monitor's is. Inbound counters are
 * their own: a flood of mail to a team never spends its outbound sampling.
 * A people's inbox stops at HUMAN_JUDGE_SHARE of the team and instance caps.
 */
async function spendJudgeCaps(
  db: Db,
  p: { teamId: string; inboxId: string; kind: InboxKind; settings: MonitorSettings; now: Date },
): Promise<boolean> {
  const share = p.kind === "human" ? HUMAN_JUDGE_SHARE : 1;
  const teamCap = Math.floor(p.settings.teamDailyCap * share);
  const instanceCap = Math.floor(p.settings.instanceDailyCap * share);
  const day = utcDay(p.now);
  const c = schema.usageCounters;
  const [total] = resultRows<{ n: number | null }>(
    await db.execute(
      sql`select sum(${c.inboundJudged})::int as n from ${c} where ${c.day} = ${day}`,
    ),
  );
  if ((total?.n ?? 0) >= instanceCap) return false;
  try {
    return await db.transaction(async (raw) => {
      const tx = raw as unknown as Db;
      const team = await tx.execute(sql`
        insert into ${c} (team_id, day, inbound_judged) values (${p.teamId}, ${day}, 1)
        on conflict (team_id, day) do update set inbound_judged = ${c.inboundJudged} + 1
          where ${c.inboundJudged} < ${teamCap}
        returning inbound_judged`);
      const u = schema.inboxUsageDaily;
      const inbox = await tx.execute(sql`
        insert into ${u} (inbox_id, day, judged) values (${p.inboxId}, ${day}, 1)
        on conflict (inbox_id, day) do update set judged = ${u.judged} + 1
          where ${u.judged} < ${INBOUND_JUDGE_PER_INBOX_DAILY}
        returning judged`);
      if (resultRows(team).length === 0 || resultRows(inbox).length === 0) throw new CapsSpent();
      return true;
    });
  } catch (err) {
    if (err instanceof CapsSpent) return false;
    throw err;
  }
}

export interface InboundJudgeRun {
  /** Null when the judge was not asked, or could not answer. */
  verdict: InboundJudgeVerdict | null;
  /** The membership's judge record: its status is judged, or why not (screening_cap, body_purged, a judge error class). */
  record: InboxJudgeRecord;
}

/**
 * What the image reader made of a received message, for the judge's block,
 * and the images the judge's own call shows (ABUSE_VISION=typesafe); null
 * when there was nothing to read.
 */
export type ReceivedMediaReader = (
  raw: Buffer,
  parsed: ReceivedMetadata,
) => Promise<{ findings: MediaFindings; images: readonly Uint8Array[] } | null>;

/**
 * The inbound judge on one received message for one inbox: a judged message
 * of the day's caps spent first, then the message read into the judge's
 * block and the judge asked, a throttle retried `retries` times. The
 * received.screen job runs it on mail held pending, and a release on a hold
 * made before screening. Its images are read only after the caps are spent,
 * so the caps bound the image reader too.
 */
export async function judgeReceived(
  db: Db,
  deps: {
    judge: AbuseJudge;
    keyring: Keyring;
    settings: MonitorSettings;
    timeoutMs: number;
    retries: number;
    /** The first wait after a throttle (THROTTLE_BACKOFF_MS by default); each retry doubles it. */
    backoffMs?: number | undefined;
    /** Waits between throttled calls; tests skip the wait. */
    sleep?: ((ms: number) => Promise<void>) | undefined;
    /** Set while ABUSE_VISION is configured: the worker's read of images and files. */
    readMedia?: ReceivedMediaReader | undefined;
  },
  p: {
    row: ReceivedEmailRow;
    tier: SenderTrust;
    /** Whose inbox: the people's inbox questions, or the agent ones. Absent reads as an agent's. */
    kind?: InboxKind | undefined;
    inboxId: string;
    now: Date;
    /** A later call on a message that already spent the day's caps once. */
    retry?: boolean | undefined;
  },
): Promise<InboundJudgeRun> {
  const record = (status: string, latencyMs: number, model?: string): InboxJudgeRecord => ({
    version: abuseRules().judge.inbound.version,
    model: model ?? deps.judge.model,
    status,
    latency_ms: latencyMs,
  });
  const screen = deps.judge.screen?.bind(deps.judge);
  if (!screen) return { verdict: null, record: record("off", 0) };
  const teamId = p.row.teamId;
  if (
    !p.retry &&
    !(await spendJudgeCaps(db, {
      teamId,
      inboxId: p.inboxId,
      kind: p.kind ?? "agent",
      settings: deps.settings,
      now: p.now,
    }))
  ) {
    return { verdict: null, record: record("screening_cap", 0) };
  }
  const raw = await openReceivedRaw(p.row, deps.keyring);
  if (!raw) return { verdict: null, record: record("body_purged", 0) };
  const parsed = await parseReceivedMetadata(raw);
  const i = schema.inboxes;
  const [owner] = await db
    .select({ teamName: schema.teams.name, address: i.emailAddress })
    .from(i)
    .innerJoin(schema.teams, eq(schema.teams.id, i.teamId))
    .where(and(eq(i.id, p.inboxId), eq(i.teamId, teamId)));
  // SECURITY: the inbox's own domain alone. A team may hold domains of unrelated
  // customers, and none of their names may reach the judge's provider with another's mail.
  const own = owner && routableAddress(owner.address);
  const media = await deps.readMedia?.(raw, parsed).catch((err: unknown) => {
    // The text alone still gets a verdict.
    console.warn(`received.screen: media of ${p.row.id} not read`, err);
    return null;
  });
  const images = media?.images ?? [];
  const blockFor = (findings: MediaFindings | undefined) =>
    buildInboundJudgeBlock({
      kind: p.kind,
      teamName: owner?.teamName ?? "",
      ownerDomains: own ? [own.domain] : [],
      fromName: p.row.fromName,
      from: p.row.from,
      tier: p.tier,
      authentication: p.row.authentication,
      replyTo: p.row.replyTo,
      subject: p.row.subject,
      html: parsed.html,
      text: parsed.text,
      attachments: parsed.attachments,
      automated: p.row.automated,
      media: findings,
    });
  const block = blockFor(media?.findings);
  // The block counted the shown images as read; asked again without them, it must not.
  const textBlock = () => {
    const f = media?.findings;
    if (!f || images.length === 0) return block;
    return blockFor({
      ...f,
      images: {
        ...f.images,
        read: Math.max(0, f.images.read - images.length),
        notRead: f.images.notRead + images.length,
        why: [...f.images.why, "no answer from the judge"],
      },
    });
  };
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const ask = (withImages: boolean) =>
        screen(withImages ? block : textBlock(), {
          signal: AbortSignal.timeout(deps.timeoutMs),
          kind: p.kind,
          images: withImages ? images : undefined,
        });
      // An image call never costs a verdict the text alone would get.
      const verdict = await ask(images.length > 0).catch((err: unknown) => {
        if (images.length === 0) throw err;
        return ask(false);
      });
      return { verdict, record: record("judged", Date.now() - started, verdict.model) };
    } catch (err) {
      const errorClass = judgeErrorClass(err);
      if (errorClass === "throttled" && attempt < deps.retries) {
        await sleep((deps.backoffMs ?? THROTTLE_BACKOFF_MS) * 2 ** attempt);
        continue;
      }
      return { verdict: null, record: record(errorClass, Date.now() - started) };
    }
  }
}

/** What a verdict holds a message for: injection first, then phishing; null under the line. */
export function heldReason(
  v: Pick<InboundJudgeVerdict, "injectionScore" | "phishingScore">,
): "injection" | "phishing" | null {
  if (v.injectionScore >= INBOUND_QUARANTINE_SCORE) return "injection";
  if (v.phishingScore >= INBOUND_QUARANTINE_SCORE) return "phishing";
  return null;
}

/**
 * Why a people's inbox delivers a held-level verdict with a warning: the
 * most telling of its reasons, else its category, else phishing.
 */
export function inboxWarning(v: Pick<InboundJudgeVerdict, "reasons" | "category">): InboxWarning {
  if (v.reasons.includes("credential_lure")) return "credential_lure";
  if (v.reasons.includes("image_lure")) return "image_lure";
  if (v.category === "scam" || v.category === "malware") return v.category;
  if (v.reasons.includes("unsafe_action")) return "payment_request";
  if (v.reasons.includes("concealed")) return "hidden_text";
  return "phishing";
}

/** The judge a release asks first, and how long a person waits on it. */
export interface ReleaseScreen {
  judge: AbuseJudge;
  timeoutMs: number;
  /** The process's settings reader; without one the row is read. */
  settings?: (() => Promise<MonitorSettings>) | undefined;
}

/** A release's judge from ABUSE_JUDGE's config; undefined while the content monitor is off. */
export function releaseScreen(
  config: AbuseJudgeConfig | null,
  settings?: (() => Promise<MonitorSettings>) | undefined,
): ReleaseScreen | undefined {
  if (!config) return undefined;
  return {
    judge: createTypesafeJudge(config),
    // A person waits on the answer: no longer than mail waits on a screening call.
    timeoutMs: Math.min(config.timeoutMs, SCREEN_JUDGE_TIMEOUT_MS),
    settings,
  };
}
