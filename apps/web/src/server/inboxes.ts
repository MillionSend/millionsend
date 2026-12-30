import {
  abuseJudgeConfig,
  env,
  isCloudDeployment,
  receivingEnabled,
  sharedInboxDomain,
} from "@millionsend/config";
import {
  createSharedNameReview,
  type DeliveryDeps,
  type DownloadSigning,
  deriveInboxKeys,
  deriveReceivedDownloadKey,
  fetchEffectivePlan,
  hasHeaderControlChar,
  type InboxActor,
  type InboxDeps,
  type InboxError,
  type InboxSendDeps,
  liveInbox,
  type PersonalSend,
  PLAN_INBOX_LIMIT,
  parseInboxActor,
  REPLY_FROM_NAMES,
  type ReleaseRefusal,
  type ReleaseResult,
  releaseScreen,
  type SendOutcome,
  type SesUnsuppressEnqueue,
  SHARED_SUBDOMAIN_FIRST_RETRY_MS,
  type SharedSending,
  settleSharedSubdomain,
  teamSharedSending,
  type WebhookEnqueue,
} from "@millionsend/core";
import { type Db, schema } from "@millionsend/db";
import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, gte, inArray, isNotNull, lte } from "drizzle-orm";
import { z } from "zod";
import { apiBaseUrl } from "@/lib/api-base-url";
import { latestLater } from "@/lib/send-later";
import { getKeyring } from "./keyring";
import type { SessionRole } from "./membership";
import { enqueueInboxForward, enqueueSharedSubdomain } from "./queue";
import { RetryAfter } from "./retry-after";

// No nested quantifier: grouping by four overflows V8's backtracking stack on MiB-long input.
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Files a composer attaches. Core checks the size cap and program files on
 * every send and draft, and the worker drops a content type that is no bare
 * media type before it goes out.
 */
export const attachmentsInput = z.array(
  z.object({
    filename: z
      .string()
      .min(1)
      .max(1000)
      .refine(
        (name) => !hasHeaderControlChar(name),
        "filename must not contain control characters",
      ),
    content: z
      .string()
      .refine((b64) => b64.length % 4 === 0 && BASE64_RE.test(b64), "content must be valid base64"),
    contentType: z.string().max(255).optional(),
  }),
);

const SCHEDULE_SLACK_MS = 5 * 60_000;

/**
 * What a person adds to a send from an inbox: their pick of From name and a
 * time to send it at. `personalSend` maps it to core, signed with the
 * inbox's signature.
 */
export const personalInput = {
  fromName: z.enum(REPLY_FROM_NAMES).optional(),
  scheduledAt: z
    .date()
    .refine((at) => at <= latestLater(new Date()), "schedule_too_far")
    // A past time would send at once; a few minutes of clock drift are no such ask.
    .refine((at) => at.getTime() > Date.now() - SCHEDULE_SLACK_MS, "schedule_in_past")
    .optional(),
};

export function personalSend(input: {
  fromName?: PersonalSend["fromName"];
  scheduledAt?: Date | undefined;
  quote?: boolean | undefined;
}): PersonalSend {
  const { fromName, scheduledAt, quote } = input;
  return { fromName, scheduledAt, quote, sign: true };
}

/** What received mail's download links are signed with, and the host that serves them. */
export function downloadSigning(): DownloadSigning {
  return {
    key: deriveReceivedDownloadKey(Buffer.from(env.MASTER_ENCRYPTION_KEY ?? "", "base64")),
    baseUrl: apiBaseUrl(),
  };
}

/** The dashboard acts as the signed-in person, who may approve held sends and release quarantine. */
export function userActor(ctx: { session: { user: { id: string } } }): InboxActor {
  return { kind: "user", userId: ctx.session.user.id };
}

interface Enqueues {
  enqueueEmailSend?: ((emailId: string, opts?: { startAfter?: Date }) => Promise<void>) | undefined;
  enqueueWebhookDeliveries?: WebhookEnqueue | undefined;
  enqueueSesUnsuppress?: SesUnsuppressEnqueue | undefined;
}

export function inboxDeps(ctx: Enqueues): InboxDeps {
  return {
    sharedInboxDomain: sharedInboxDomain() ?? null,
    receivingEnabled: receivingEnabled(),
    enqueueWebhookDeliveries: ctx.enqueueWebhookDeliveries,
    unsuppressSes: ctx.enqueueSesUnsuppress,
    judgeSharedNames: createSharedNameReview(abuseJudgeConfig()),
  };
}

export function inboxSendDeps(
  ctx: Enqueues & Pick<InboxSendDeps, "monitorSettings"> & { db: Db },
): InboxSendDeps {
  return {
    db: ctx.db,
    keyring: getKeyring(),
    isCloud: isCloudDeployment(),
    // Absent in tests: the reconcile sweep re-enqueues accepted rows.
    enqueueEmailSend: ctx.enqueueEmailSend ?? (async () => {}),
    inboxKeys: deriveInboxKeys(Buffer.from(env.MASTER_ENCRYPTION_KEY ?? "", "base64")),
    sharedInboxDomain: sharedInboxDomain() ?? null,
    enqueueWebhookDeliveries: ctx.enqueueWebhookDeliveries,
    monitorSettings: ctx.monitorSettings,
  };
}

const TRPC_CODE = {
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  422: "UNPROCESSABLE_CONTENT",
  429: "TOO_MANY_REQUESTS",
  503: "SERVICE_UNAVAILABLE",
} as const;

/** A core refusal as a dashboard error: its status picks the code, the API's message rides along. */
export function inboxFailure(error: InboxError): TRPCError {
  return new TRPCError({
    code: TRPC_CODE[error.status],
    message: error.message,
    ...(error.retryAfterSec !== undefined ? { cause: new RetryAfter(error.retryAfterSec) } : {}),
  });
}

/** What a reply, forward, new send or approval did: sent, or held as a draft for a person. */
export function sendResult(outcome: SendOutcome) {
  if (outcome.kind === "refused") throw inboxFailure(outcome.error);
  return outcome.kind === "sent"
    ? { kind: "sent" as const, emailId: outcome.email.email_id, threadId: outcome.threadId }
    : {
        kind: "draft" as const,
        draftId: outcome.draft.id,
        reasons: outcome.draft.approval_reasons,
      };
}

/**
 * The release is committed by the time its forward is queued; a queue
 * outage must not read as a failed release.
 */
async function forwardQuietly(p: { receivedEmailId: string; inboxId: string }) {
  try {
    await enqueueInboxForward(p);
  } catch (err) {
    console.error("inbox.forward enqueue failed after a release", err);
  }
}

/** A dashboard release: the queues, the keyring its events name attachments with, the judge it asks first. */
export function releaseDeps(ctx: Enqueues & Pick<InboxSendDeps, "monitorSettings">): DeliveryDeps {
  return {
    enqueueWebhookDeliveries: ctx.enqueueWebhookDeliveries,
    enqueueInboxForward: forwardQuietly,
    keyring: getKeyring(),
    screen: releaseScreen(abuseJudgeConfig(), ctx.monitorSettings),
  };
}

/** Who releases from the dashboard: the person, and whether their role may also trust a sender. */
export function releaser(ctx: { session: { user: { id: string } }; role: SessionRole }) {
  return { actor: userActor(ctx), admin: ctx.role === "owner" || ctx.role === "admin" };
}

/** A release refusal as a dashboard error: its message is the key the dialog maps to copy. */
export function releaseFailure(reason: ReleaseRefusal): TRPCError {
  switch (reason) {
    case "not_found":
      return new TRPCError({ code: "NOT_FOUND" });
    case "not_quarantined":
      return new TRPCError({ code: "CONFLICT", message: reason });
    case "allowlist_full":
      return new TRPCError({ code: "UNPROCESSABLE_CONTENT", message: reason });
    case "forbidden":
    case "trust_not_allowed":
      return new TRPCError({ code: "FORBIDDEN", message: reason });
    case "screening_unavailable":
      return new TRPCError({ code: "SERVICE_UNAVAILABLE", message: reason });
  }
}

/** What a release did: released, or held again by screening; a refusal throws. */
export function releaseResult(result: ReleaseResult) {
  if (!result.ok) throw releaseFailure(result.reason);
  return result.outcome === "released"
    ? {
        outcome: result.outcome,
        releasedAt: result.releasedAt,
        trustedSender: result.trustedSender,
      }
    : {
        outcome: result.outcome,
        reason: result.reason,
        injectionScore: result.injectionScore,
        phishingScore: result.phishingScore,
      };
}

/** Names behind encoded actors, read in one query per kind; a deleted one keeps no name. */
export async function actorNames(db: Db, teamId: string, encoded: string[]) {
  const actors = encoded.map(parseInboxActor);
  const ids = (kind: string, pick: (a: ReturnType<typeof parseInboxActor>) => string | null) => [
    ...new Set(actors.filter((a) => a.kind === kind).flatMap((a) => pick(a) ?? [])),
  ];
  const userIds = ids("user", (a) => (a.kind === "user" ? a.userId : null));
  const keyIds = ids("api_key", (a) => (a.kind === "api_key" ? a.apiKeyId : null));
  const clientIds = ids("oauth", (a) => (a.kind === "oauth" ? a.clientId : null));
  const [users, keys, clients] = await Promise.all([
    userIds.length
      ? db
          .select({ id: schema.user.id, name: schema.user.name })
          .from(schema.user)
          .where(inArray(schema.user.id, userIds))
      : [],
    keyIds.length
      ? db
          .select({ id: schema.apiKeys.id, name: schema.apiKeys.name })
          .from(schema.apiKeys)
          .where(and(eq(schema.apiKeys.teamId, teamId), inArray(schema.apiKeys.id, keyIds)))
      : [],
    clientIds.length
      ? db
          .select({ id: schema.oauthClient.clientId, name: schema.oauthClient.name })
          .from(schema.oauthClient)
          .where(inArray(schema.oauthClient.clientId, clientIds))
      : [],
  ]);
  const names = new Map<string, string | null>([
    ...users.map((u) => [`user:${u.id}`, u.name] as const),
    ...keys.map((k) => [`api_key:${k.id}`, k.name] as const),
    ...clients.map((c) => [`oauth:${c.id}`, c.name] as const),
  ]);
  return actors.map((a) => {
    const key =
      a.kind === "user"
        ? `user:${a.userId}`
        : a.kind === "api_key"
          ? `api_key:${a.apiKeyId}`
          : a.kind === "oauth"
            ? `oauth:${a.clientId}`
            : "";
    return { kind: a.kind, name: names.get(key) ?? null };
  });
}

/** The From of each answered received email, by id: who a reply_to_redirect hold sidestepped. */
export async function answeredSenders(
  db: Db,
  teamId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const r = schema.receivedEmails;
  const rows = await db
    .select({ id: r.id, from: r.from })
    .from(r)
    .where(and(eq(r.teamId, teamId), inArray(r.id, [...new Set(ids)])));
  return new Map(rows.map((row) => [row.id, row.from]));
}

/**
 * Why a sent email waited for approval and who approved it, when it went out
 * from a held inbox draft. The draft's own reasons clear on send, so they are
 * read back from the email.drafted activity that held it last.
 */
export async function approvedDraftOf(db: Db, teamId: string, emailId: string) {
  const d = schema.inboxDrafts;
  const [draft] = await db
    .select({
      id: d.id,
      inboxId: d.inboxId,
      replyToEmailId: d.replyToEmailId,
      decidedBy: d.decidedBy,
      decidedAt: d.decidedAt,
      createdAt: d.createdAt,
    })
    .from(d)
    .where(and(eq(d.teamId, teamId), eq(d.emailId, emailId), isNotNull(d.decidedBy)))
    .limit(1);
  if (!draft?.decidedBy || !draft.decidedAt) return null;
  const a = schema.inboxActivity;
  const [drafted] = await db
    .select({ decision: a.decision })
    .from(a)
    .where(
      and(
        eq(a.teamId, teamId),
        eq(a.inboxId, draft.inboxId),
        eq(a.draftId, draft.id),
        eq(a.action, "email.drafted"),
        gte(a.createdAt, draft.createdAt),
        lte(a.createdAt, draft.decidedAt),
      ),
    )
    .orderBy(desc(a.createdAt))
    .limit(1);
  const reasons = drafted?.decision?.reasons ?? [];
  const [senders, [approvedBy]] = await Promise.all([
    reasons.includes("reply_to_redirect") && draft.replyToEmailId
      ? answeredSenders(db, teamId, [draft.replyToEmailId])
      : new Map<string, string>(),
    actorNames(db, teamId, [draft.decidedBy]),
  ]);
  return {
    reasons,
    sender: senders.get(draft.replyToEmailId ?? "") ?? null,
    approvedBy: approvedBy ?? { kind: "system" as const, name: null },
  };
}

/**
 * Settles the team's subdomain label on the shared inbox domain, or has the
 * worker retry it, first SHARED_SUBDOMAIN_FIRST_RETRY_MS later, while the
 * name review can't answer or the settle fails. Never throws: the team
 * stands either way.
 */
export async function settleTeamSubdomain(db: Db, teamId: string): Promise<void> {
  const shared = sharedInboxDomain();
  if (!shared) return;
  const now = new Date();
  try {
    const outcome = await settleSharedSubdomain(db, {
      teamId,
      sharedInboxDomain: shared,
      review: createSharedNameReview(abuseJudgeConfig()),
      now,
    });
    if (outcome === "settled") return;
  } catch (err) {
    console.warn(`shared subdomain of team ${teamId} not settled; the worker retries`, err);
  }
  await enqueueSharedSubdomain(
    teamId,
    now,
    new Date(now.getTime() + SHARED_SUBDOMAIN_FIRST_RETRY_MS),
  );
}

/** What the team's addresses on the shared domain may send now, on its effective plan. */
export async function sharedSending(
  ctx: Pick<InboxSendDeps, "monitorSettings"> & { db: Db; teamId: string },
): Promise<SharedSending> {
  return teamSharedSending(
    ctx.db,
    { isCloud: isCloudDeployment(), monitorSettings: ctx.monitorSettings },
    (await fetchEffectivePlan(ctx.db, ctx.teamId)) ?? "free",
  );
}

/** Catch-all receiving is a paid feature on cloud; self-host has no plans. */
export async function catchAllAllowed(db: Db, teamId: string): Promise<boolean> {
  return !isCloudDeployment() || ((await fetchEffectivePlan(db, teamId)) ?? "free") !== "free";
}

/** The team's live inboxes against its plan's cap; no limit off cloud or on uncapped plans. */
export async function planUsage(db: Db, teamId: string) {
  const [row] = await db
    .select({ n: count() })
    .from(schema.inboxes)
    .where(and(eq(schema.inboxes.teamId, teamId), liveInbox(new Date())));
  const plan = isCloudDeployment() ? ((await fetchEffectivePlan(db, teamId)) ?? "free") : null;
  return { used: row?.n ?? 0, limit: plan ? PLAN_INBOX_LIMIT[plan] : null };
}
