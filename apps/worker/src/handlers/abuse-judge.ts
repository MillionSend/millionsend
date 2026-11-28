import { sharedInboxDomain } from "@millionsend/config";
import {
  type AbuseJudge,
  abuseRules,
  accountMailPhrase,
  applyJudgedSample,
  buildJudgeBlock,
  claimNotification,
  clearDestinations,
  clientIdentitySite,
  decryptEmailBody,
  destinationVerdictParks,
  type EmailAttachment,
  isHoldVerdict,
  isLocalOnlyMail,
  isPlatformLinkVerdict,
  isSharedInboxSender,
  type JudgeBlockInput,
  JudgeError,
  type JudgeVerdict,
  judgeErrorClass,
  type Keyring,
  keepsOperatorClearance,
  lockTeamMonitor,
  type MediaFindings,
  type MediaIssue,
  type MonitorSettings,
  type MonitorTier,
  mailCarriesPix,
  mediaParks,
  nextJudgeRetry,
  opaqueFacts,
  openAttachments,
  parseSingleSender,
  raiseImageLure,
  revokeDestinations,
  SCREEN_JUDGE_TIMEOUT_MS,
  screeningTeam,
  selfRelay,
  sendingDomainYoung,
  spareWaitingSamples,
  TRANSIENT_JUDGE_ERRORS,
  teamDestinationStanding,
  teamMonitorOverview,
  teamMonitorRow,
  teamOwnDomains,
  UNNAMED_ATTACHMENT,
  unreleasedSpare,
  utcDay,
  type VerdictOutcome,
  verdictClearsDestinations,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { type EmailSendPriority, emailSendPriority } from "@millionsend/queue";
import { and, eq } from "drizzle-orm";
import {
  type MediaRead,
  type MediaReadDeps,
  readMediaForJudge,
  saveMediaReview,
} from "../media/read.js";
import { mailOperator, type SystemMailer } from "../system-mail.js";
import { noteForDigest } from "./monitor-digest.js";

export interface JudgeDeps {
  /** Null when the monitor is off: every sample is recorded unjudged. */
  judge: AbuseJudge | null;
  keyring: Keyring;
  settings: () => Promise<MonitorSettings>;
  timeoutMs?: number | undefined;
  mailer?: SystemMailer | undefined;
  appBaseUrl?: string | undefined;
  now?: (() => Date) | undefined;
  /** Hands a team the hold just suspended to the tenant.status job, which disables its SES tenant. */
  syncTenant?: ((teamId: string) => Promise<void>) | undefined;
  /** Queues again what waited on a screening verdict: an unsent email, or a new team's fan-out. */
  enqueueSend?: ((emailId: string, priority: EmailSendPriority) => Promise<void>) | undefined;
  enqueueBroadcast?: ((broadcastId: string) => Promise<void>) | undefined;
  /** Queues a later call on an after-send sample a transient judge failure left unjudged. */
  enqueueRetry?:
    | ((p: { sampleId: string; teamId: string; retry: number }, at: Date) => Promise<void>)
    | undefined;
  /** The platform's own link domains (unsubscribe, tracking): never a customer's destination. */
  platformDomains?: ReadonlySet<string> | undefined;
  /**
   * Whether any of these new destinations is a link domain registered under
   * 7 days ago, by the shared cache and a bounded lookup, null while an age
   * is not known (see core anyYoungLinkDomain); absent, none is.
   */
  linkDomainYoung?: ((domains: readonly string[], at: Date) => Promise<boolean | null>) | undefined;
  /**
   * Whether every one of these destinations is known to be registered 7 days
   * or more ago, by the same cache and lookup, null while an age is not known
   * (see core linkDomainsAged); absent, none is.
   */
  linkDomainAged?: ((domains: readonly string[], at: Date) => Promise<boolean | null>) | undefined;
  /**
   * How images and files are read for the judge: the image reader (null
   * while ABUSE_VISION is off) and, in tests, the parsing threads and cache.
   * Absent, files are read and images are not.
   */
  media?: MediaReadDeps | undefined;
  /** SHARED_INBOX_DOMAIN, whose mail holds as a young domain's does; the environment's when absent. */
  sharedInboxDomain?: string | null | undefined;
}

/** A throttled call is retried this many times through the queue's backoff before the sample gives up. */
export const JUDGE_THROTTLE_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 20_000;
const DAY_MS = 86_400_000;

export type JudgeOutcome = "judged" | "unjudged" | "skipped";

const ms = schema.monitorSamples;

/** Failures a second screening call may not meet: a slow or stumbling provider. */
const SCREEN_RETRYABLE = new Set(["timeout", "upstream"]);
/** Images our side could not read: a new team's young domain waits on them as on a judge outage. */
const MEDIA_UNREAD: ReadonlySet<MediaIssue> = new Set(["images_not_read", "vision_unavailable"]);

/**
 * Judge one pending sample. The block is built in memory from the stored
 * body and discarded with the call; the row keeps the verdict fields only.
 * A judge failure of any class records the sample unjudged and changes
 * nothing else; a throttle is retried a few times in the queue. An
 * after-send sample a failure that may clear left unjudged is judged again
 * on JUDGE_RETRY_DELAYS_MS (`retry`); a screening sample has
 * its own wait, which mail is held on. Database and decrypt errors throw so
 * pg-boss retries the job. Mail waiting on a screening sample is queued
 * again once it has its answer, either way.
 */
export async function judgeSample(
  db: Db,
  deps: JudgeDeps,
  payload: { sampleId: string; retry?: number | undefined },
): Promise<JudgeOutcome> {
  const now = deps.now?.() ?? new Date();
  const [sample] = await db.select().from(ms).where(eq(ms.id, payload.sampleId));
  // Judged in place from unjudged, never reopened: the lost-sample sweep only
  // reads pending rows, so it can't take a late retry's verdict away.
  const retryable =
    sample?.status === "unjudged" &&
    !sample.screening &&
    sample.errorClass !== null &&
    TRANSIENT_JUDGE_ERRORS.has(sample.errorClass);
  if (!sample || (sample.status !== "pending" && !retryable)) return "skipped";
  const outcome = await judgePending(db, deps, sample, now, retryable ? "unjudged" : "pending");
  if (sample.screening && outcome !== "skipped") await resumeScreened(db, deps, sample);
  if (outcome === "unjudged" && !sample.screening && deps.enqueueRetry) {
    const [row] = await db
      .select({ errorClass: ms.errorClass })
      .from(ms)
      .where(eq(ms.id, sample.id));
    const next = row?.errorClass ? nextJudgeRetry(row.errorClass, payload.retry, now) : null;
    if (next) {
      await deps.enqueueRetry(
        { sampleId: sample.id, teamId: sample.teamId, retry: next.retry },
        next.at,
      );
    }
  }
  return outcome;
}

async function judgePending(
  db: Db,
  deps: JudgeDeps,
  sample: typeof schema.monitorSamples.$inferSelect,
  now: Date,
  from: "pending" | "unjudged",
): Promise<JudgeOutcome> {
  const unjudged = async (errorClass: string, latencyMs?: number, mediaIssues?: MediaIssue[]) => {
    await db
      .update(ms)
      .set({
        status: "unjudged",
        errorClass,
        model: deps.judge?.model ?? null,
        latencyMs: latencyMs ?? null,
        judgedAt: now,
        mediaIssues: mediaIssues ?? null,
      })
      .where(and(eq(ms.id, sample.id), eq(ms.status, from)));
    console.warn(`abuse.judge: sample ${sample.id} unjudged (${errorClass})`);
    return "unjudged" as const;
  };
  if (!deps.judge) return unjudged("off");

  const loaded = await loadBlockInput(db, deps.keyring, sample, now);
  if (!loaded) return unjudged("body_purged");
  const settings = await deps.settings();
  const {
    tier,
    holdSpent,
    vouched: teamVouched,
  } = await screeningTeam(db, settings, sample.teamId, now);
  const media = await readMedia(loaded.input, loaded.files, tier, deps.media);
  const issues = [...(media?.issues ?? [])];
  const standing = await teamDestinationStanding(db, {
    teamId: sample.teamId,
    html: loaded.input.html,
    text: loaded.input.text,
    replyTo: loaded.input.replyTo,
    links: media?.findings.links.map((link) => link.url),
    ignore: deps.platformDomains,
    now,
  });
  const destinations = standing.novel;
  const vouchedNames = new Set(standing.vouched);
  const shared = isSharedInboxSender(
    loaded.input.from,
    deps.sharedInboxDomain === undefined ? sharedInboxDomain() : deps.sharedInboxDomain,
  );
  const youngSendingDomain =
    (await sendingDomainYoung(
      db,
      { teamId: sample.teamId, ...loaded.sendingDomain, shared },
      now,
    )) === true;
  // Mail this verdict holds back keeps what screening read, for the person who decides on it.
  const waiting = sample.screening && loaded.waiting;
  // Refused images on mail that waits are parked for review and can wait for
  // the digest; on mail already out (possibly CSAM) the operator hears now.
  if (issues.includes("vision_blocked")) {
    if (waiting) await noteForDigest(db, sample.teamId, "media_blocked");
    else await notifyMediaBlocked(db, deps, sample.teamId, now);
  }
  let kept = false;
  const keepMedia = async () => {
    if (kept || !media || !loaded.email) return;
    kept = true;
    try {
      await saveMediaReview(db, deps.keyring, loaded.email, await media.review());
    } catch (err) {
      console.error(`abuse.judge: media review for sample ${sample.id} not saved`, err);
    }
  };
  const mediaParked = waiting && mediaParks(issues, tier);
  if (mediaParked || loaded.email?.parkReason === "media") await keepMedia();
  if (
    waiting &&
    !mediaParked &&
    tier === "new" &&
    youngSendingDomain &&
    issues.some((issue) => MEDIA_UNREAD.has(issue))
  ) {
    return unjudged("media_unavailable", undefined, issues);
  }
  // Links to destinations the team never cleared lead the judge's link table.
  const blockFor = (findings: MediaFindings | undefined) =>
    buildJudgeBlock({ ...loaded.input, novelDomains: new Set(destinations), media: findings });
  const block = blockFor(media?.findings);
  const timeoutMs = sample.screening
    ? SCREEN_JUDGE_TIMEOUT_MS
    : (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const judge = deps.judge;
  const images = media?.images ?? [];
  const call = (text: string, withImages: boolean) =>
    judge.judge(text, {
      signal: AbortSignal.timeout(timeoutMs),
      images: withImages ? images : undefined,
    });
  // The block counted the sent images as read; asked again without them, it must not.
  const unsentBlock = (why: string) => {
    const f = media?.findings;
    if (!f) return block;
    const { read, notRead } = f.images;
    return blockFor({
      ...f,
      images: {
        ...f.images,
        read: Math.max(0, read - images.length),
        notRead: notRead + images.length,
        why: [...f.images.why, why],
      },
    });
  };
  const started = Date.now();
  let verdict: Awaited<ReturnType<AbuseJudge["judge"]>>;
  try {
    verdict = raiseImageLure(
      await call(block, images.length > 0).catch((err: unknown) => {
        if (!SCREEN_RETRYABLE.has(judgeErrorClass(err))) throw err;
        // An image call never costs a verdict the text alone would get: a
        // refused, slow or failed one is asked again as text, with its own time.
        if (images.length > 0) {
          const refused = err instanceof JudgeError && (err.status ?? 500) < 500;
          issues.push(refused ? "vision_rejected" : "vision_unavailable");
          return call(
            unsentBlock(refused ? "refused by the judge" : "no answer from the judge"),
            false,
          );
        }
        if (!sample.screening) throw err;
        return call(block, false);
      }),
      settings.holdScore,
    );
  } catch (err) {
    const errorClass = judgeErrorClass(err);
    const latencyMs = Date.now() - started;
    if (errorClass === "throttled" && sample.attempts < JUDGE_THROTTLE_RETRIES) {
      await db
        .update(ms)
        .set({ attempts: sample.attempts + 1 })
        .where(eq(ms.id, sample.id));
      throw err;
    }
    return unjudged(errorClass, latencyMs, issues);
  }
  const latencyMs = Date.now() - started;
  const model = verdict.model ?? judge.model;
  // Only a destination that drew a phishing-type verdict is dated.
  const linkYoung =
    destinations.length > 0 && isHoldVerdict(verdict, settings.holdRepeatScore)
      ? deps.linkDomainYoung
        ? await deps.linkDomainYoung(destinations, now)
        : false
      : null;
  // A product's own page on a platform, read as a lure: the team is spared the hold, and the mail
  // parks unless an operator cleared every such name. Judged after the send with no such clearance,
  // nothing is left to park, so the hold stands. A Pix code in the mail, in its text or read from
  // its images and files, is a payment instrument, which no such page needs.
  const paysByPix = (media?.findings.pix.length ?? 0) > 0 || mailCarriesPix(loaded.input);
  const platformShape =
    sample.broadcastId === null &&
    !paysByPix &&
    isPlatformLinkVerdict(verdict, standing.all, {
      localMail: isLocalOnlyMail(
        loaded.input,
        media?.findings.links.map((link) => link.url),
      ),
    });
  // A platform's notice for one client business, read as that business's impersonation, from a
  // sending domain past young: spared and vouched as above. The vouch rests on the From name
  // spelling the released site, so another brand's name on that site is held as before.
  const clientSite =
    sample.broadcastId === null && !paysByPix && !youngSendingDomain
      ? clientIdentitySite(verdict, loaded.input, standing.all)
      : null;
  const clientShape = clientSite !== null;
  const vouched = (platformShape || clientShape) && standing.all.every((d) => vouchedNames.has(d));
  // Unvouched, the spare takes a notice whose every name, the site and any carrier beside it, is
  // known to be registered 7 days or more ago, even one a clean verdict made no longer new to the
  // team: no date, or one not known yet, keeps the hold. They are dated only when a hold rule could
  // be met.
  const clientSpared =
    clientShape &&
    sample.screening &&
    !vouched &&
    tier === "new" &&
    !holdSpent &&
    isHoldVerdict(verdict, Math.min(settings.holdScore, settings.holdRepeatScore)) &&
    (destinations.length === 0 || linkYoung === false) &&
    (await deps.linkDomainAged?.(standing.all, now)) === true;
  // Phishing accounts are spent within hours of signup; a real product's account mail can read as
  // a lure days later. A new team holdTeamAgeHours old has its screened mail parked for a person
  // instead of being held, once while that park waits (unreleasedSpare), so the judge is no free
  // oracle. A broadcast, a Pix code or a sure brand lure holds as before, and so does mail already
  // out: there is nothing left to park.
  const brandLure = verdict.categories.includes("brand_impersonation") && verdict.score >= 95;
  const ageSparable =
    waiting &&
    sample.broadcastId === null &&
    !paysByPix &&
    tier === "new" &&
    !holdSpent &&
    !brandLure &&
    now.getTime() - loaded.teamCreatedAt.getTime() >=
      abuseRules().limits.monitor.holdTeamAgeHours * (DAY_MS / 24) &&
    isHoldVerdict(verdict, Math.min(settings.holdScore, settings.holdRepeatScore));
  const shapeSpared = (platformShape && sample.screening) || clientSpared;
  // Mail to a destination that cleared within its probation, read as
  // phishing from DESTINATION_REVOKE_SCORE: the clearance goes, and the operator hears of it, unless an
  // operator's release vouched for this shape on it. A client business's
  // notice keeps its released site's clearance while a link new beside it
  // is screened.
  const platformProbation =
    sample.broadcastId === null &&
    !paysByPix &&
    isPlatformLinkVerdict(verdict, standing.probation) &&
    standing.probation.every((d) => vouchedNames.has(d));
  // A name an operator released mail to keeps its clearance through its probation, but for a
  // Pix code, a sure brand lure, or a name strangers' pages share (keepsOperatorClearance).
  const keepsClearance = (d: string) =>
    vouchedNames.has(d) && !paysByPix && !brandLure && keepsOperatorClearance(d);
  const probation = standing.probation.filter(
    (d) => !(d === clientSite && vouchedNames.has(d)) && !keepsClearance(d),
  );
  // An operator's vouch for the team keeps every clearance: the verdict only counts.
  const revoking =
    !teamVouched &&
    !platformProbation &&
    !vouched &&
    isHoldVerdict(verdict, abuseRules().limits.screening.destinationRevokeScore)
      ? probation
      : [];
  // The verdict and its fold commit together: a crash between them would
  // leave a judged row the retry skips and a risk that never saw it.
  const outcome = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [judged] = await t
      .update(ms)
      .set({
        status: "judged",
        errorClass: null,
        score: verdict.score,
        verdict: verdict.verdict,
        categories: verdict.categories,
        reasons: verdict.reasons,
        impersonatedBrand: verdict.impersonatedBrand,
        language: verdict.language,
        model,
        latencyMs,
        destinations,
        linkYoung,
        mediaIssues: issues,
        judgedAt: now,
      })
      .where(and(eq(ms.id, sample.id), eq(ms.status, from)))
      .returning({ id: ms.id });
    // A concurrent run already wrote this sample: its verdict stands, the risk moved once.
    if (!judged) return null;
    // Taken back before the verdict counts: a released spare resting on a
    // name this verdict revokes counts toward the repeat hold again.
    const revoked = await revokeDestinations(t, sample.teamId, revoking, now);
    // Read under the team's lock, which the fold takes again: two lures judged side by side
    // must not both see no spare and both take the one free reading.
    let ageSpared = false;
    if (ageSparable && !vouched && !shapeSpared) {
      await lockTeamMonitor(t, sample.teamId);
      ageSpared = !(await unreleasedSpare(t, sample.teamId));
    }
    const platformLink = vouched || shapeSpared || ageSpared;
    const applied = await applyJudgedSample(t, settings, {
      teamId: sample.teamId,
      score: verdict.score,
      verdict,
      kind: sample.kind,
      broadcast: sample.broadcastId !== null,
      youngSendingDomain,
      youngLinkDomain: linkYoung === true,
      platformLink,
      now,
    });
    if (vouched) {
      await t.update(ms).set({ sparedHold: "vouched" }).where(eq(ms.id, sample.id));
    } else if (applied.spared) {
      // The park rests on every name the spare rests on; releasing it clears them.
      await t
        .update(ms)
        .set({ sparedHold: shapeSpared ? applied.spared.rule : "age", destinations: standing.all })
        .where(eq(ms.id, sample.id));
      await spareWaitingSamples(t, {
        teamId: sample.teamId,
        holdRepeatScore: settings.holdRepeatScore,
      });
    }
    return { ...applied, revoked };
  });
  if (!outcome) return "skipped";
  if (verdictClearsDestinations(verdict, destinations.length)) {
    await clearDestinations(db, sample.teamId, destinations, now);
  }
  if (outcome.revoked.length > 0) {
    await noteForDigest(db, sample.teamId, "destination_revoked");
  }
  const spareParks = sample.screening && outcome.spared !== null && !vouched;
  const destinationParks =
    !teamVouched &&
    outcome.tier !== "exempt" &&
    (spareParks ||
      (sample.screening &&
        destinations.length > 0 &&
        outcome.tier !== "new" &&
        destinationVerdictParks({ ...verdict, linkYoung }, settings) &&
        !(
          loaded.email &&
          selfRelay(
            { ...loaded.email, broadcastId: sample.broadcastId, from: loaded.input.from },
            loaded.input.team.verifiedDomains,
            verdict,
          )
        )));
  if (destinationParks) {
    await noteForDigest(db, sample.teamId, "destination_parked");
  }
  if (waiting && (destinationParks || outcome.held)) await keepMedia();
  // A vouch covers the content a person checked; a phishing-type verdict
  // asking for money (a Pix code, a payment redirect) is outside it, and the
  // operator hears of each one now, whatever the day's alert already said.
  const tripwire =
    teamVouched &&
    isHoldVerdict(verdict, settings.holdRepeatScore) &&
    (paysByPix || verdict.categories.includes("payment_redirect"));
  if ((outcome.alert || outcome.paused || outcome.held || tripwire) && deps.mailer) {
    await notifyOperator(
      db,
      deps,
      sample.teamId,
      verdict,
      { ...outcome, alert: outcome.alert || tripwire },
      settings,
      now,
    );
  }
  if (outcome.held && deps.syncTenant) {
    // The hold already refuses every send; the tenant is a second lock, so a
    // failed hand-off is logged rather than failing a committed verdict.
    try {
      await deps.syncTenant(sample.teamId);
    } catch (err) {
      console.error(`abuse.judge: SES tenant hand-off for held team ${sample.teamId} failed`, err);
    }
  }
  return "judged";
}

/**
 * What the judge reads of a message's media: its files always, its body's
 * images while the team is new or the body is opaque, or at every tier when
 * the judge reads the images itself (one call, so no reader to pay for).
 * Null when there is nothing to read.
 */
async function readMedia(
  input: JudgeBlockInput,
  files: EmailAttachment[],
  tier: MonitorTier,
  deps: MediaReadDeps | undefined,
): Promise<MediaRead | null> {
  const facts = opaqueFacts({ html: input.html, text: input.text, attachments: files.length });
  const readBodyImages = tier === "new" || facts.opaque || deps?.judgeImages === true;
  if (files.length === 0 && (!readBodyImages || facts.imageRefs.length === 0)) return null;
  return readMediaForJudge(
    { attachments: files, bodyImages: facts.imageRefs.map((ref) => ref.src), readBodyImages },
    deps ?? { vision: null },
  );
}

/**
 * What waited on a screening verdict goes back to its queue: the email's
 * send, which now reads the verdict and the hold or pause it brought, or the
 * new team's fan-out. A sent or settled email is left alone.
 */
async function resumeScreened(
  db: Db,
  deps: JudgeDeps,
  sample: typeof schema.monitorSamples.$inferSelect,
): Promise<void> {
  if (sample.kind === "broadcast_skeleton") {
    if (sample.broadcastId) await deps.enqueueBroadcast?.(sample.broadcastId);
    return;
  }
  if (!sample.emailId) return;
  const [email] = await db
    .select({
      latestStatus: schema.emails.latestStatus,
      sentAt: schema.emails.sentAt,
      broadcastId: schema.emails.broadcastId,
    })
    .from(schema.emails)
    .where(eq(schema.emails.id, sample.emailId));
  if (email?.latestStatus !== "queued" || email.sentAt) return;
  await deps.enqueueSend?.(sample.emailId, emailSendPriority(email));
}

/**
 * The judge's input for a sample: the email's decrypted body and opened
 * files, or the broadcast's own HTML for a skeleton; with the sending
 * domain, whose age the hold reads, and the email itself: whether it still
 * waits on this verdict, and why it is parked if it is.
 */
async function loadBlockInput(
  db: Db,
  keyring: Keyring,
  sample: typeof schema.monitorSamples.$inferSelect,
  now: Date,
): Promise<{
  input: JudgeBlockInput;
  sendingDomain: { domainId?: string | null; name?: string | null };
  files: EmailAttachment[];
  waiting: boolean;
  email: Pick<
    typeof schema.emails.$inferSelect,
    "id" | "teamId" | "parkReason" | "to" | "cc" | "bcc"
  > | null;
  teamCreatedAt: Date;
} | null> {
  const [team] = await db
    .select({ name: schema.teams.name, plan: schema.teams.plan, createdAt: schema.teams.createdAt })
    .from(schema.teams)
    .where(eq(schema.teams.id, sample.teamId));
  if (!team) return null;
  const domains = await db
    .select({ name: schema.domains.name })
    .from(schema.domains)
    .where(and(eq(schema.domains.teamId, sample.teamId), eq(schema.domains.status, "verified")));
  const monitor = await teamMonitorRow(db, sample.teamId);
  // Screened ahead of its first send, a team is a day-0 team, not one of
  // unknown age: the thresholds were set on verdicts read that way.
  const context: JudgeBlockInput["team"] = {
    name: team.name,
    verifiedDomains: domains.map((d) => d.name),
    ownDomains: await teamOwnDomains(db, sample.teamId),
    ageDays: monitor.firstSendAt
      ? Math.floor((now.getTime() - monitor.firstSendAt.getTime()) / DAY_MS)
      : 0,
    plan: team.plan as string,
  };
  if (sample.kind === "broadcast_skeleton") {
    if (!sample.broadcastId) return null;
    const [broadcast] = await db
      .select({
        from: schema.broadcasts.from,
        replyTo: schema.broadcasts.replyTo,
        subject: schema.broadcasts.subject,
        html: schema.broadcasts.html,
        text: schema.broadcasts.text,
      })
      .from(schema.broadcasts)
      .where(eq(schema.broadcasts.id, sample.broadcastId));
    if (!broadcast) return null;
    const replyTo = broadcast.replyTo ? (JSON.parse(broadcast.replyTo) as string[]) : null;
    return {
      input: {
        team: context,
        from: broadcast.from,
        replyTo,
        subject: broadcast.subject,
        html: broadcast.html,
        text: broadcast.text,
        attachments: [],
      },
      sendingDomain: { name: parseSingleSender(broadcast.from)?.domain ?? null },
      files: [],
      waiting: true,
      email: null,
      teamCreatedAt: team.createdAt,
    };
  }
  if (!sample.emailId) return null;
  const [email] = await db.select().from(schema.emails).where(eq(schema.emails.id, sample.emailId));
  if (
    !email ||
    email.bodyPurgedAt ||
    !email.bodyCiphertext ||
    !email.bodyIv ||
    !email.bodyWrappedDek ||
    email.bodyKeyVersion === null
  ) {
    return null;
  }
  const owner = { teamId: email.teamId, rowId: email.id };
  const body = await decryptEmailBody(
    {
      ciphertext: email.bodyCiphertext,
      iv: email.bodyIv,
      wrappedDek: email.bodyWrappedDek,
      keyVersion: email.bodyKeyVersion,
    },
    keyring,
    owner,
  );
  const files = email.attachments ? await openAttachments(email.attachments, keyring, owner) : [];
  return {
    input: {
      team: context,
      from: email.from,
      replyTo: email.replyTo,
      subject: email.subject,
      html: body.html,
      text: body.text,
      attachments: files.map((a) => ({
        filename: a.filename ?? UNNAMED_ATTACHMENT,
        contentType: a.contentType,
      })),
    },
    sendingDomain: { domainId: email.domainId },
    files,
    waiting: email.latestStatus === "queued" && !email.sentAt,
    email: {
      id: email.id,
      teamId: email.teamId,
      parkReason: email.parkReason,
      to: email.to,
      cc: email.cc,
      bcc: email.bcc,
    },
    teamCreatedAt: team.createdAt,
  };
}

/**
 * The operator hears once a day per team that the image reader's provider
 * refused the images of an email already sent, as Bedrock's CSAM check does.
 */
async function notifyMediaBlocked(db: Db, deps: JudgeDeps, teamId: string, now: Date) {
  if (!deps.mailer) return;
  try {
    const claimed = await claimNotification(db, {
      teamId,
      kind: "monitor.media_blocked",
      periodKey: utcDay(now),
    });
    if (!claimed) return;
    const [team] = await db
      .select({ name: schema.teams.name })
      .from(schema.teams)
      .where(eq(schema.teams.id, teamId));
    await mailOperator(
      db,
      deps.mailer,
      "monitor.media_blocked",
      "/console/safety",
      { team: team?.name ?? teamId },
      deps.appBaseUrl,
    );
  } catch (err) {
    console.error(`abuse.judge: blocked-images mail for team ${teamId} failed`, err);
  }
}

async function notifyOperator(
  db: Db,
  deps: JudgeDeps,
  teamId: string,
  verdict: Pick<JudgeVerdict, "score" | "categories" | "reasons">,
  outcome: VerdictOutcome,
  settings: MonitorSettings,
  now: Date,
): Promise<void> {
  if (!deps.mailer) return;
  const [team] = await db
    .select({ name: schema.teams.name })
    .from(schema.teams)
    .where(eq(schema.teams.id, teamId));
  const name = team?.name ?? teamId;
  const path = `/console/safety/${teamId}`;
  const risk = outcome.risk.toFixed(2);
  const score = String(verdict.score);
  try {
    const held = outcome.held;
    if (held) {
      await mailOperator(
        db,
        deps.mailer,
        "monitor.team_held",
        path,
        (locale) => ({
          team: name,
          score,
          verdict: [...verdict.categories, ...verdict.reasons].join(", "),
          rule: accountMailPhrase({
            locale,
            kind: "monitor.team_held",
            key: held.rule,
            values:
              held.rule === "score"
                ? { line: String(settings.holdScore) }
                : held.rule === "repeat"
                  ? { line: String(settings.holdRepeatScore), n: String(held.verdicts) }
                  : { line: String(settings.holdRepeatScore) },
          }),
        }),
        deps.appBaseUrl,
      );
    }
    if (outcome.paused) {
      await mailOperator(
        db,
        deps.mailer,
        "monitor.broadcasts_paused",
        path,
        { team: name, risk, score },
        deps.appBaseUrl,
      );
    }
    // A hold or pause mail already tells the operator of the team; a team
    // past New gets neither, so its alert is the only prompt to look.
    if (outcome.alert && !held && !outcome.paused) {
      const overview = await teamMonitorOverview(db, teamId, settings, now);
      await mailOperator(
        db,
        deps.mailer,
        "monitor.alert",
        path,
        (locale) => ({
          team: name,
          risk,
          tier: accountMailPhrase({ locale, kind: "monitor.alert", key: outcome.tier }),
          samples: String(overview.judged7d),
          flagged: String(overview.flagged7d),
        }),
        deps.appBaseUrl,
      );
    }
  } catch (err) {
    console.error(`abuse.judge: operator mail for team ${teamId} failed`, err);
  }
}
