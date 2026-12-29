import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { type AcceptEmailDeps, acceptEmail, SYSTEM_MAIL_TAG } from "./accept-email.js";
import type { AccountMailKind } from "./account-mail.js";
import { CONSOLE_CODE_MINUTES } from "./console-code.js";
import { createFixedWindowLimiter } from "./domain-lifecycle.js";
import { parseSingleSender } from "./sender-address.js";
import { extractAddrSpec, hashRecipient, mailboxIdentity } from "./suppressions.js";
import { INVITE_TTL_MS } from "./team-invitations.js";
import { fetchTeamStanding, SILENT_SUSPENSIONS } from "./team-standing.js";
import { DAY_MS } from "./utc-day.js";

export const RESET_TOKEN_TTL_MINUTES = 30;
export const VERIFY_TOKEN_TTL_MINUTES = 60;
export const UPDATES_TOKEN_TTL_HOURS = 24;

/**
 * Kinds whose body holds a live credential (a signed link that resets a
 * password, verifies an address, accepts an invitation or confirms a
 * subscription, or the console's one-time code), each with how long the
 * credential works: the worker ends one that waited longer than that, which
 * would only deliver a dead link. The worker purges these
 * the moment SES accepts the message: the row lives in the team that owns
 * the sender domain, where every member, full-access key and connected app
 * could otherwise read the credential while it is valid. Every other kind
 * carries plain dashboard links and keeps its body for the normal retention
 * window.
 */
export const CREDENTIAL_MAIL_TTL_MS: ReadonlyMap<string, number> = new Map<SystemMailKind, number>([
  ["password_reset", RESET_TOKEN_TTL_MINUTES * 60_000],
  ["email_verification", VERIFY_TOKEN_TTL_MINUTES * 60_000],
  ["invitation", INVITE_TTL_MS],
  ["updates.confirm", UPDATES_TOKEN_TTL_HOURS * 3_600_000],
  ["console_code", CONSOLE_CODE_MINUTES * 60_000],
]);

export type SystemMailKind =
  | "password_reset"
  | "email_verification"
  | "invitation"
  | "console_code"
  | "quota.warning"
  | "quota.reached"
  | "quota.paused"
  | "deliverability.warning"
  | "deliverability.paused"
  | "region.paused"
  | "region.resumed"
  | "region.ses_complaints"
  | "region.ses_enforcement"
  | "region.teams_held"
  | "platform.free_fuse"
  | "platform.send_burst"
  | "team.ses_paused"
  | "team.ses_resumed"
  | "webhook.failing"
  | "webhook.auto_disabled"
  | "webhook.backlog"
  | "updates.confirm"
  | AccountMailKind;

/**
 * The only notices about a team that still reach it while it is suspended:
 * the suspension and reinstatement (each under its own rules), the security
 * receipts and billing. Everything else about the team is muted, so a new
 * kind stays quiet until it is listed here, and a silent suspension mutes
 * these too: the team must not learn that it was caught (Stripe still sends
 * its own receipts). Mail about a person's own account and mail to the
 * operator name no team, so no suspension mutes them.
 */
export const SENT_WHILE_SUSPENDED: ReadonlySet<SystemMailKind> = new Set<SystemMailKind>([
  "team.suspended",
  "team.reinstated",
  "api_key.created",
  "webhook.secret_rotated",
  "member.joined",
  "billing.payment_failed",
  "billing.plan_activated",
  "billing.plan_changed",
  "billing.cancel_scheduled",
  "billing.cancel_reminder",
  "billing.downgraded",
]);

/**
 * Kinds that reach an address on a stranger's say-so: anyone can sign up as
 * any address, any team can invite one, and anyone can ask for product
 * updates at one. However many accounts and teams ask, one address gets at
 * most RECIPIENT_MAIL_PER_HOUR of these a clock hour and
 * RECIPIENT_MAIL_PER_DAY a UTC day. A person retrying a sign-up needs three
 * or four, and a few invitations a day still fit.
 */
export const RECIPIENT_CAPPED_KINDS: ReadonlySet<SystemMailKind> = new Set<SystemMailKind>([
  "email_verification",
  "invitation",
  "updates.confirm",
]);
export const RECIPIENT_MAIL_PER_HOUR = 5;
export const RECIPIENT_MAIL_PER_DAY = 10;

// ponytail: per-process windows that a restart resets; the web, the one
// process that sends these kinds, runs as one. Move to a table if it ever
// runs as several.
const recipientHourly = createFixedWindowLimiter(RECIPIENT_MAIL_PER_HOUR, 3_600_000);
const recipientDaily = createFixedWindowLimiter(RECIPIENT_MAIL_PER_DAY, DAY_MS);

export interface SystemMailMessage {
  /** `Name <user@domain>` or a bare address; one of the instance's sender env vars. */
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  kind: SystemMailKind;
  /**
   * The team an owner notice is about, which the suspension mutes check. Mail
   * to the instance operator never names one: a verdict on a suspended team is
   * what the operator needs to see.
   */
  aboutTeamId?: string | undefined;
}

export interface SenderDomainOwner {
  teamId: string;
  domainId: string;
  /** The SES region the sender's identity is verified in. */
  region: string;
}

/**
 * The team whose verified `domains` row names the sender's exact host — the
 * inverse of verifySenderDomain, and the whole of how an instance designates
 * where its own account mail is logged: verifying the sender's domain in a
 * team is the designation. Exact host, as everywhere: owning `example.com`
 * does not cover `mail.example.com`.
 *
 * Cloud refuses the same name in two teams, whatever the region, so the
 * answer is single-valued there. Self-host may hold one name in several
 * teams; the oldest verified row wins, which is also the row a later re-key
 * demotes last.
 */
export async function findSenderDomainOwner(
  db: Db,
  from: string,
): Promise<SenderDomainOwner | null> {
  const sender = parseSingleSender(from);
  if (!sender) return null;
  const d = schema.domains;
  const [row] = await db
    .select({ teamId: d.teamId, domainId: d.id, region: d.region })
    .from(d)
    .where(and(eq(d.name, sender.domain), eq(d.status, "verified")))
    .orderBy(sql`${d.verifiedAt} asc nulls last`, asc(d.createdAt))
    .limit(1);
  return row ?? null;
}

/** The accept pipeline refused the message; the reason is acceptEmail's. */
export class SystemMailRefused extends Error {
  constructor(readonly reason: string) {
    super(`system mail refused: ${reason}`);
    this.name = "SystemMailRefused";
  }
}

export interface SystemSendDeps extends AcceptEmailDeps {
  /**
   * SESv2 Simple send outside the pipeline: for senders no team owns (owner
   * null — the deployment's default region), and as the fallback when the
   * pipeline fails for a sender a team does own (that domain's region).
   */
  raw(message: SystemMailMessage, owner: SenderDomainOwner | null): Promise<void>;
}

export interface SystemMailOptions {
  /**
   * Runs in the accept transaction with the new email's id, so a row naming
   * that email commits with it, before the worker can take its job. Never
   * runs on the raw path, which leaves no email row.
   */
  completeInTx?: ((tx: Db, emailId: string) => Promise<void>) | undefined;
}

const warnedSenders = new Set<string>();

/**
 * One account email (password reset, invitation, owner notification…).
 *
 * When a team owns the sender's verified domain the message rides the same
 * accept pipeline as customer mail into that team — emails row, quota
 * counters, SES events by tag, webhooks — uncapped: `accepted` still
 * counts, but a parked password reset would expire before any quota freed. Topic-less, so a recipient's one-click
 * unsubscribe never blocks account mail (the hosted page promises exactly
 * that) while hard bounces, complaints and manual suppressions still apply.
 *
 * No owner: the raw SES path, byte for byte what every instance did before
 * a team verified the domain. A refusal (all suppressed, or a recipient over
 * its cap) throws and never falls back — the suppression list and the cap
 * are the point. A failure inside accept (keyring, database, queue) falls
 * back to raw so account mail outlives an outage of the pipeline it
 * normally rides.
 */
export async function sendSystemMail(
  deps: SystemSendDeps,
  message: SystemMailMessage,
  opts: SystemMailOptions = {},
): Promise<"pipeline" | "raw" | "muted"> {
  const suspended = message.aboutTeamId
    ? (await fetchTeamStanding(deps.db, message.aboutTeamId))?.suspended
    : null;
  if (
    suspended &&
    (SILENT_SUSPENSIONS.includes(suspended.reason) || !SENT_WHILE_SUSPENDED.has(message.kind))
  ) {
    return "muted";
  }
  if (RECIPIENT_CAPPED_KINDS.has(message.kind)) {
    // Keyed on the mailbox: +tags and Gmail's dots reach the same inbox.
    const key = hashRecipient(mailboxIdentity(extractAddrSpec(message.to)));
    // The hour refuses first, so a send it refuses leaves the day's budget alone.
    if (recipientHourly(key) || recipientDaily(key)) {
      throw new SystemMailRefused("recipient_capped");
    }
  }
  const owner = await findSenderDomainOwner(deps.db, message.from);
  if (!owner) {
    if (!warnedSenders.has(message.from)) {
      warnedSenders.add(message.from);
      console.warn(
        `system mail: no team holds a verified domain for ${message.from}; account emails are sent raw and not logged. Verify its domain in a team to log them there.`,
      );
    }
    await deps.raw(message, null);
    return "raw";
  }
  let result: Awaited<ReturnType<typeof acceptEmail>>;
  try {
    result = await acceptEmail(
      deps,
      { teamId: owner.teamId, billing: "uncapped", apiKeyId: null },
      {
        from: message.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        domainId: owner.domainId,
        tags: { [SYSTEM_MAIL_TAG]: message.kind },
      },
      { completeInTx: opts.completeInTx },
    );
  } catch (err) {
    console.error(`system mail: accept failed for ${message.kind}, sending raw`, err);
    await deps.raw(message, owner);
    return "raw";
  }
  if (!result.ok) throw new SystemMailRefused(result.reason);
  return "pipeline";
}
