import { getConnInfo } from "@hono/node-server/conninfo";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { API_RATE_LIMIT_PER_MINUTE_DEFAULT } from "@millionsend/config";
import {
  type AcceptEmailPayload,
  type AcceptEmailResult,
  type ApiKeyAuth,
  acceptEmail,
  admitNewAccount,
  authenticateApiKey,
  beginIdempotent,
  broadcastAudience,
  broadcastSendSpacingMs,
  buildUnsubscribeUrl,
  CONTACT_PROPERTY_MAX_KEYS,
  CONTACT_PROPERTY_VALUE_MAX_LENGTH,
  type ContactActivityRow,
  type ContactEventContext,
  type ContactPropertyTypes,
  type ContactSnapshot,
  cancelBroadcastRows,
  canonicalBodyHash,
  clearUnsubscribeSuppression,
  completeIdempotent,
  contactPropertiesChange,
  contactRoom,
  contactSnapshotColumns,
  countApiKeyRequest,
  countDistinctRecipients,
  countParked,
  DAY_MS,
  decryptEmailBody,
  deleteTopic,
  emitContactEvents,
  emitSuppressionEvents,
  enforceDomainWarmup,
  eraseRecipient,
  errorClassAndCode,
  exceededSendSize,
  extractTokenPrefix,
  fetchAccountScore,
  fetchDeliverabilityHealth,
  fetchEmailInsights,
  fetchTeamQuota,
  fetchTeamStanding,
  findSuppressed,
  findTopicOptOuts,
  fixedWindowCounter,
  getWarmup,
  heldByNewDomainLimit,
  INBOX_KEY_FROM_MESSAGE,
  INBOX_KEY_SCOPE_MESSAGE,
  type InboxKeys,
  inboxKeyAllows,
  isAdminRole,
  isSharedInboxSender,
  type Keyring,
  limitSpent,
  loadContactPropertyTypes,
  MAX_ATTACHMENT_BYTES,
  type MonitorSettings,
  MX_DELIVER_PATH,
  MX_INGEST_PATH,
  makeUnsubscribeToken,
  markSegmentsStale,
  monthlyQuotaMessage,
  type NewDomainLimit,
  newAccountCap,
  newDomainLimitEtas,
  newDomainLimitFullMessage,
  newDomainLimitPlanCap,
  newDomainLimitStatus,
  noteTransactionalSends,
  numericPropertyValue,
  PACING_HORIZON_MAX_RETENTION_DAYS,
  PLAN_CONTACT_LIMIT,
  pacingHorizonDays,
  parsePropertyDate,
  parseScheduledAt,
  planCaps,
  planRegionSend,
  QUOTA_BACKLOG_DAYS,
  quotaChargeAt,
  quotaRoom,
  quotaUsage,
  recordContactActivity,
  recountSegment,
  regionPause,
  releaseIdempotent,
  releaseNewAccount,
  releasePeriodCount,
  releaseQuota,
  reserveDailyQuota,
  reservedSenderRefusal,
  reserveQuota,
  reviewBacklogLimit,
  roundUpToSlot,
  SCHEDULED_AT_FORMS,
  type SendRefusal,
  type SesUnsuppressEnqueue,
  SHARED_REFUSALS,
  scoreBand,
  secondsToNextUtcDay,
  secondsUntil,
  segmentContactsWhere,
  segmentFilterSchema,
  senderDomain,
  sendingBroadcasts,
  sendRefusal,
  sendRefusalError,
  sesMessageIdHeader,
  sharedModeReason,
  storedPropertyValue,
  TEAM_RATE_LIMIT_PER_MINUTE_DEFAULT,
  teamPlanHold,
  teamQuota,
  teamSharedSending,
  transitionQueueState,
  type UndeliverableRecipient,
  undeliverableRecipientMessage,
  undeliverableRecipients,
  unstorableValueMessage,
  utcDay,
  type VirusResult,
  verifySenderDomain,
  type WebhookEnqueue,
  warmupBroadcastPlans,
  warmupPastHorizon,
  warmupSendPreview,
  webhookBatch,
  wireAttachments,
  wireLastEvent,
} from "@millionsend/core";
import { captureError } from "@millionsend/core/error-tracking-node";
import type { Db } from "@millionsend/db";
import { keysetCursorWhere, schema } from "@millionsend/db";
import type { SegmentFilter } from "@millionsend/db/schema";
import type { SerializedSesEvent } from "@millionsend/queue";
import {
  type CertFetcher,
  isAllowedSnsUrl,
  parseSesEvent,
  type SnsMessage,
  snsMessageSchema,
  verifySnsMessage,
} from "@millionsend/ses";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { secureHeaders } from "hono/secure-headers";
import { INTERNAL_AUTH, registerMcp } from "./mcp.js";
import { loggedBody, maskEmailPathSegments } from "./request-log.js";
import { registerApiKeyRoutes } from "./routes/api-keys.js";
import {
  type CloudflareEventsDeps,
  registerCloudflareEventsRoute,
} from "./routes/cloudflare-events.js";
import { registerContactPropertyRoutes } from "./routes/contact-properties.js";
import { type DomainsSesDeps, registerDomainRoutes } from "./routes/domains.js";
import { registerInboxSendRoutes } from "./routes/inbox-send.js";
import { registerInboxRoutes } from "./routes/inboxes.js";
import { registerMxIngestRoutes, registerReceivingRoutes } from "./routes/receiving.js";
import { registerSuppressionRoutes } from "./routes/suppressions.js";
import { registerTemplateRoutes } from "./routes/templates.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import {
  addContactSegmentResponseSchema,
  batchContactsHeadersSchema,
  batchContactsQuerySchema,
  batchContactsRequestSchema,
  batchContactsResponseSchema,
  batchEmailRequestSchema,
  batchEmailResponseSchema,
  batchGetContactsRequestSchema,
  batchGetContactsResponseSchema,
  batchRemoveContactsRequestSchema,
  batchRemoveContactsResponseSchema,
  broadcastIdResponseSchema,
  type ContactInclude,
  type CreateContactRequest,
  cancelBroadcastResponseSchema,
  cancelEmailResponseSchema,
  contactIdResponseSchema,
  contactPreferencesLinkResponseSchema,
  createBroadcastRequestSchema,
  createContactRequestSchema,
  createSegmentRequestSchema,
  createTopicRequestSchema,
  deliverabilityResponseSchema,
  emailInsightsResponseSchema,
  errorSchema,
  getBroadcastResponseSchema,
  getContactResponseSchema,
  getEmailResponseSchema,
  getSegmentResponseSchema,
  type ListQuery,
  listBroadcastsResponseSchema,
  listContactsQuerySchema,
  listContactsResponseSchema,
  listContactTopicsResponseSchema,
  listEmailsResponseSchema,
  listQuerySchema,
  listSegmentsResponseSchema,
  listTopicsResponseSchema,
  parseContactInclude,
  type QUEUED_REASONS,
  removeBroadcastResponseSchema,
  removeContactResponseSchema,
  removeContactSegmentResponseSchema,
  removeEmailResponseSchema,
  removeSegmentResponseSchema,
  removeTopicResponseSchema,
  type SendEmailRequest,
  segmentResponseSchema,
  sendBroadcastRequestSchema,
  sendBroadcastResponseSchema,
  sendEmailRequestSchema,
  sendEmailResponseSchema,
  topicIdResponseSchema,
  topicResponseSchema,
  updateBroadcastRequestSchema,
  updateContactRequestSchema,
  updateContactTopicsRequestSchema,
  updateContactTopicsResponseSchema,
  updateEmailRequestSchema,
  updateEmailResponseSchema,
  updateSegmentRequestSchema,
  updateTopicRequestSchema,
} from "./schemas.js";

export interface SnsIngestDeps {
  /** Only these topics may deliver events; everything else is rejected. */
  allowedTopicArns: readonly string[];
  fetchCert: CertFetcher;
  enqueueSesEvent: (event: SerializedSesEvent, snsMessageId: string) => Promise<void>;
  /** Overridable for tests; default fetches the (validated) SubscribeURL. */
  confirmSubscription?: ((subscribeUrl: string) => Promise<void>) | undefined;
}

export interface ApiDeps {
  db: Db;
  keyring: Keyring;
  /** Cloud enforces plan quotas; self-host sends without caps. */
  isCloud: boolean;
  /** ONBOARDING_EMAIL_FROM: no customer send may use it (core reservedSenderRefusal). */
  onboardingEmailFrom?: string | undefined;
  /** OPENAI_APPS_CHALLENGE_TOKEN: served at /.well-known/openai-apps-challenge. */
  openaiAppsChallengeToken?: string | undefined;
  /**
   * Hands an accepted email to the send queue. REQUIRED: accepting mail
   * without a producer would strand it in "queued" forever.
   */
  enqueueEmailSend: (
    emailId: string,
    opts?: { startAfter?: Date; bulk?: boolean },
  ) => Promise<void>;
  /**
   * Hands a scheduled broadcast to the fan-out queue. Optional: without it a
   * send still commits (status scheduled) and the broadcasts.reconcile sweep
   * picks the broadcast up.
   */
  enqueueBroadcastSend?:
    | ((broadcastId: string, opts?: { startAfter?: Date }) => Promise<void>)
    | undefined;
  /**
   * Hands a webhook delivery row to the delivery queue, for the contact and
   * suppression events the API publishes. Optional: without it the rows still
   * land and the webhooks.reconcile sweep sends them within fifteen minutes.
   */
  enqueueWebhookDeliveries?: WebhookEnqueue | undefined;
  /**
   * Scrubs a deleted contact's address from the team's history in the worker.
   * Optional: without it the delete request erases inline before returning.
   */
  enqueueRecipientErase?: ((teamId: string, address: string) => Promise<void>) | undefined;
  /**
   * Clears addresses a team removed from its suppression list from SES's
   * account-level list, in the worker. Optional: without it only the row goes.
   */
  enqueueSesUnsuppress?: SesUnsuppressEnqueue | undefined;
  /**
   * Looks up a domain's registration date in the worker (the warm-up's
   * input), on create and on verification. Optional: the worker's sweep
   * asks for any domain that was never looked up.
   */
  enqueueDomainAge?: ((domainId: string) => Promise<void>) | undefined;
  /**
   * The key the hosted unsubscribe page verifies tokens with (core
   * deriveUnsubscribeKey over MASTER_ENCRYPTION_KEY). With appBaseUrl it lets
   * POST /contacts/{id}/preferences-link mint links; omitted → that route 422s.
   */
  unsubscribeSecretKey?: Buffer | undefined;
  /**
   * Inbound mail on this instance (RECEIVING_MX_HOST set): the host receiving
   * domains point their MX at, and the bearer secret the MX presents
   * (MX_INGEST_SECRET). Omitted → the internal MX endpoints do not exist
   * (404), domains report receiving disabled and enabling it is a 422.
   */
  receiving?: { mxHost: string; ingestSecret: string } | undefined;
  /**
   * Signs received mail's download links (core deriveReceivedDownloadKey over
   * MASTER_ENCRYPTION_KEY). Kept apart from `receiving`: mail stored before
   * an instance stopped receiving stays readable until retention removes it.
   */
  receivedDownloadKey?: Buffer | undefined;
  /** Thread-token and received-secret keys (core deriveInboxKeys over MASTER_ENCRYPTION_KEY). */
  inboxKeys?: InboxKeys | undefined;
  /** SHARED_INBOX_DOMAIN; omitted → no inbox gets an address on the shared domain. */
  sharedInboxDomain?: string | undefined;
  /** The trust & safety settings reader (monitorSettingsReader); omitted → sends read the row. */
  monitorSettings?: (() => Promise<MonitorSettings>) | undefined;
  /** clamd's scan of received mail (CLAMAV_HOST); omitted → nothing is scanned. */
  scanVirus?: ((raw: Buffer) => Promise<VirusResult>) | undefined;
  /**
   * Hands a membership waiting for the inbound judge to the worker. Optional:
   * the sends.reconcile sweep re-enqueues memberships left pending.
   */
  enqueueScreening?:
    | ((p: { receivedEmailId: string; inboxId: string }) => Promise<void>)
    | undefined;
  /** Hands a delivered message to its inbox's forward_to job. */
  enqueueInboxForward?:
    | ((p: { receivedEmailId: string; inboxId: string }) => Promise<void>)
    | undefined;
  /** SES event ingestion; omitted → the endpoint does not exist (404). */
  sns?: SnsIngestDeps | undefined;
  /**
   * Cloudflare Email Service events from the events Worker
   * (CLOUDFLARE_EVENTS_SECRET set); omitted → POST /cloudflare/events does
   * not exist (404).
   */
  cloudflareEvents?: CloudflareEventsDeps | undefined;
  /** SES identity management; omitted → the /domains routes do not exist (404). */
  ses?: DomainsSesDeps | undefined;
  /**
   * Broadcast emails embed unsubscribe links built from APP_BASE_URL; without
   * it POST /broadcasts/{id}/send is rejected (same precondition the web
   * router enforces).
   */
  appBaseUrl?: string | undefined;
  /** Host of the hosted unsubscribe pages when they have their own; omitted → appBaseUrl. */
  unsubscribeBaseUrl?: string | undefined;
  /**
   * Public origin of this API, when a reverse proxy serves it somewhere other
   * than port 3001 of the dashboard host. Omitted → derived from appBaseUrl.
   * MCP tokens are bound to it, so it must match what clients actually dial.
   */
  publicApiUrl?: string | undefined;
  /**
   * Whether a domain may adopt a branded tracking subdomain (a customer CNAME
   * pointing at this app). Omitted means yes; false drops the CNAME from the
   * DNS checklist and refuses to store one, for a deployment that holds no
   * certificate for customer-owned hostnames.
   */
  trackingSubdomains?: boolean | undefined;
  /**
   * What the send planner reads to say when a broadcast finishes: the
   * region's SES account numbers (null when SES has not answered, which is
   * never an error) and the instance's pacing settings. Omitted → sends
   * carry no estimate and are never refused for size.
   */
  pacing?:
    | {
        regionAccount(
          region: string,
        ): Promise<{ max24h: number; sentLast24h: number; maxSendRate: number } | null>;
        reservePercent(): Promise<number>;
        rateCeiling(): Promise<number>;
        horizonDays(): Promise<number>;
      }
    | undefined;
  /** Per-key fixed-window request cap. Defaults to 600 requests/minute. */
  rateLimitPerMinute?: number | undefined;
  /** Deployed source revision, reported by /health. */
  revision?: string | undefined;
  /**
   * Per-team fixed-window request cap across all of the team's keys, so
   * minting keys cannot multiply the per-key cap. Defaults to 3000/minute.
   */
  teamRateLimitPerMinute?: number | undefined;
}

export type Env = { Variables: { auth: ApiKeyAuth; rateLimited: boolean } };

class IdempotencyTakeoverError extends Error {
  constructor() {
    super("idempotency claim taken over");
  }
}

/** The providers' event deliveries: not a customer's API call. */
const isProviderEventPath = (path: string): boolean =>
  path.startsWith("/ses/") || path.startsWith("/cloudflare/");

export function errorBody(status: number, name: string, message: string) {
  return { statusCode: status, name, message };
}

/** Wire message for a failed schema parse: `path: issue; path: issue`, a whole-object issue bare. */
export function validationMessage(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join("; ");
}

/**
 * SECURITY: a domain-scoped API key (domainId set) may only send from that one
 * verified domain; a null domainId sends from any of the team's domains. The
 * scope is server-side, resolved from the authenticated key — never the payload.
 */
function keyForbidsSendingDomain(auth: ApiKeyAuth, domainId: string): boolean {
  return auth.domainId !== null && auth.domainId !== domainId;
}

export const RESTRICTED_DOMAIN_MESSAGE = "This API key can only send from its assigned domain";

/**
 * SECURITY: which of the team's emails a key may cancel, reschedule or
 * delete. A sending_access key is confined to its own sends and a
 * domain-scoped key to its domain; an unscoped full_access key manages the
 * whole team's mail. Rows outside the scope read as not found.
 */
function emailScopeConditions(auth: ApiKeyAuth): SQL[] {
  const conditions: SQL[] = [];
  if (auth.permission === "sending_access") {
    conditions.push(auth.apiKeyId ? eq(schema.emails.apiKeyId, auth.apiKeyId) : sql`false`);
  }
  if (auth.domainId !== null) conditions.push(eq(schema.emails.domainId, auth.domainId));
  return conditions;
}

/** Wire status + body for an accept the pipeline refused; retryAfterSec goes out as retry-after. */
function acceptRejection(result: Exclude<AcceptEmailResult, { ok: true }>): {
  status: 403 | 422 | 429;
  body: ReturnType<typeof errorBody>;
  retryAfterSec?: number;
} {
  switch (result.reason) {
    case "quota_backlog_full":
      return {
        status: 429 as const,
        body: errorBody(
          429,
          "daily_quota_exceeded",
          "Daily sending quota exceeded and the queued backlog is full; retry after the UTC day rolls over",
        ),
        retryAfterSec: secondsToNextUtcDay(new Date()),
      };
    case "warmup_backlog_full":
      return {
        status: 429 as const,
        body: errorBody(429, "daily_quota_exceeded", newDomainLimitFullMessage(result)),
        retryAfterSec: secondsToNextUtcDay(new Date()),
      };
    case "monthly_quota_exceeded":
      return {
        status: 429 as const,
        body: errorBody(429, "monthly_quota_exceeded", monthlyQuotaMessage(result)),
        retryAfterSec: secondsUntil(result.periodEnd),
      };
    case "attachments_too_large":
      return {
        status: 422 as const,
        body: errorBody(
          422,
          "validation_error",
          result.maxBytes === MAX_ATTACHMENT_BYTES
            ? `Attachments exceed ${result.maxBytes / MiB} MiB in total`
            : `The email exceeds ${result.maxBytes / MiB} MiB once encoded for sending; base64 makes attachments about a third larger`,
        ),
      };
    case "all_suppressed":
      return {
        status: 422 as const,
        body: errorBody(422, "all_recipients_suppressed", "All recipients are suppressed"),
      };
    case "team_suspended":
    case "sending_paused":
      return { status: 403 as const, body: refusalBody(result) };
    case "inbox_send_policy":
      return {
        status: 403,
        body: errorBody(
          403,
          "inbox_send_policy",
          `The sending inbox's rules hold this email${result.reasons.length > 0 ? ` (${result.reasons.join(", ")})` : ""}; create it as a draft with POST /inboxes/{inbox_id}/drafts for a person to approve`,
        ),
      };
    case "shared_paused":
    case "shared_plan":
    case "shared_domain":
    case "shared_recipients": {
      const { status, name, message } = SHARED_REFUSALS[result.reason];
      return { status, body: errorBody(status, name, message) };
    }
    case "shared_team_cap": {
      const { status, name, message } = SHARED_REFUSALS.shared_team_cap;
      return {
        status,
        body: errorBody(status, name, message),
        retryAfterSec: result.retryAfterSec,
      };
    }
    case "shared_from":
      return { status: 422, body: errorBody(422, "validation_error", result.message) };
    case "inbox_send_cap_reached":
      return {
        status: 429,
        body: errorBody(
          429,
          "inbox_send_cap_reached",
          "The sending inbox reached its daily send limit; retry after the UTC day rolls over",
        ),
        retryAfterSec: result.retryAfterSec,
      };
    case "inbox_scope":
      return {
        status: 403,
        body: errorBody(403, "restricted_api_key", INBOX_KEY_FROM_MESSAGE),
      };
    case "undeliverable_recipient":
      return {
        status: 422,
        body: errorBody(
          422,
          "validation_error",
          undeliverableRecipientMessage(
            { address: result.address, reason: result.why },
            { forSend: true },
          ),
        ),
      };
  }
}

// Shared-domain addresses have no domains row, so they would otherwise fail
// sender verification with a 422 before the inbox rails could refuse them.
const sharedSenderRefusal = acceptRejection({ ok: false, reason: "shared_domain" });

/** What an accept's answer says of a held email: the day's cap it met, and the earliest it goes out. */
function newDomainLimitWarning(limit: NewDomainLimit, sendsAfter: Date) {
  return {
    code: "new_domain_limit" as const,
    message:
      limitSpent(limit) === "pool"
        ? `Your new domains sent their ${grouped(limit.pool?.cap ?? limit.cap)} emails for today. This email goes out after 00:00 UTC.`
        : `${limit.name} sent its ${grouped(limit.cap)} emails for today. This email goes out after 00:00 UTC.`,
    sends_after: sendsAfter.toISOString(),
  };
}

/**
 * The send answers for `ids` in order: each id, with a warning on the ones
 * the new domain limit holds. Any other wait, a silent hold included, adds
 * nothing, so it reads as a plain accept.
 */
async function sendAnswers(
  db: Db,
  teamId: string,
  ids: readonly string[],
): Promise<{ id: string; warning?: ReturnType<typeof newDomainLimitWarning> }[]> {
  const etas = await newDomainLimitEtas(db, { teamId, emailIds: ids });
  return ids.map((id) => {
    const eta = etas.get(id);
    return eta ? { id, warning: newDomainLimitWarning(eta.limit, eta.sendsAfter) } : { id };
  });
}

type QueuedReason = (typeof QUEUED_REASONS)[number];

const NOT_WAITING = { queued_reason: null, sends_after: null } as const;

/** An email row as the reads select it: every column, and whether the new domain limit holds it. */
const emailReadColumns = {
  ...getTableColumns(schema.emails),
  limitHeld: sql<boolean>`${heldByNewDomainLimit()}`,
};

/**
 * Why each waiting email among `rows` waits, and the earliest it goes out
 * when that is known, by id. Every silent hold reads exactly as a capacity
 * wait does: the plan's quota and its renewal while that binds, else
 * capacity with no time.
 */
async function emailWaits(
  db: Db,
  teamId: string,
  isCloud: boolean,
  rows: readonly {
    id: string;
    latestStatus: string;
    parkReason: string | null;
    limitHeld: boolean;
  }[],
): Promise<Map<string, { queued_reason: QueuedReason; sends_after: string | null }>> {
  const out = new Map<string, { queued_reason: QueuedReason; sends_after: string | null }>();
  const waiting = rows.filter((r) => r.latestStatus === "queued_quota");
  if (waiting.length === 0) return out;
  const etas = await newDomainLimitEtas(db, {
    teamId,
    emailIds: waiting.filter((r) => r.limitHeld).map((r) => r.id),
  });
  const plan = waiting.some((r) => r.parkReason !== "warmup" && r.parkReason !== "new_account")
    ? await teamPlanHold(db, teamId, isCloud)
    : null;
  const newAccount = waiting.some((r) => r.parkReason === "new_account")
    ? await newAccountCap(db, { teamId, at: new Date(), readOnly: true })
    : null;
  for (const r of waiting) {
    const [reason, at]: [QueuedReason, Date | null] = r.limitHeld
      ? ["new_domain_limit", etas.get(r.id)?.sendsAfter ?? null]
      : r.parkReason === "warmup"
        ? ["warming_up", null]
        : r.parkReason === "new_account"
          ? ["new_account_limit", newAccount?.resetsAt ?? null]
          : plan
            ? [plan.period === "day" ? "daily_quota" : "monthly_quota", plan.resumesAt]
            : ["capacity", null];
    out.set(r.id, { queued_reason: reason, sends_after: at?.toISOString() ?? null });
  }
  return out;
}

/**
 * POST /emails's answer to a shared-domain From before anything else runs,
 * or null when it goes on to the inbox rails: those addresses send there in
 * open mode only, and never under a key held to one of the team's domains.
 */
async function sharedFromRefusal(deps: ApiDeps, auth: ApiKeyAuth) {
  const sending = await teamSharedSending(deps.db, deps, auth.plan);
  if (sending.mode !== "open") {
    return acceptRejection({ ok: false, reason: sharedModeReason(sending) });
  }
  if (auth.domainId !== null) {
    return {
      status: 403 as const,
      body: errorBody(403, "restricted_api_key", RESTRICTED_DOMAIN_MESSAGE),
    };
  }
  return null;
}

/**
 * Wire body for a team sendRefusal holds; keys still authenticate so the
 * caller learns why. `sending_paused` is a MillionSend-specific error outside
 * Resend's SDK union (see docs/resend-compatibility.md, known deltas).
 */
function refusalBody(refusal: SendRefusal) {
  const { code, message } = sendRefusalError(refusal);
  return errorBody(403, code, message);
}

/** Refusal from acceptEmail inside a caller-owned batch transaction. */
class AcceptRejectedError extends Error {
  constructor(
    readonly result: Exclude<AcceptEmailResult, { ok: true }>,
    readonly index: number,
  ) {
    super(`batch item ${index} refused: ${result.reason}`);
  }
}

/** Topic lookup scoped to the caller's team — a foreign topic id is a 404. */
async function findTeamTopic(
  db: Db,
  teamId: string,
  id: string,
): Promise<{ id: string } | undefined> {
  const [row] = await db
    .select({ id: schema.topics.id })
    .from(schema.topics)
    .where(and(eq(schema.topics.id, id), eq(schema.topics.teamId, teamId)));
  return row;
}

function findEmailInsights(
  db: Db,
  teamId: string,
  email: { id: string; broadcastId: string | null },
) {
  return fetchEmailInsights(db, teamId, { emailId: email.id, broadcastId: email.broadcastId });
}

/** Maps a validated Resend-shaped send body to the shared accept payload. */
function toAcceptPayload(body: SendEmailRequest, domainId: string | null): AcceptEmailPayload {
  const attachments = body.attachments && wireAttachments(body.attachments);
  return {
    from: body.from,
    to: body.to,
    cc: body.cc,
    bcc: body.bcc,
    replyTo: body.reply_to,
    subject: body.subject,
    html: body.html,
    text: body.text,
    tags: body.tags ? Object.fromEntries(body.tags.map((t) => [t.name, t.value])) : null,
    headers: body.headers && Object.keys(body.headers).length > 0 ? body.headers : undefined,
    attachments: attachments && attachments.length > 0 ? attachments : undefined,
    // Schema-validated, so this always resolves; re-resolved here because
    // the wire value may be relative ("in 2 hours").
    scheduledAt: body.scheduled_at ? (parseScheduledAt(body.scheduled_at) ?? undefined) : undefined,
    domainId,
    topicId: body.topic_id ?? undefined,
  };
}

/**
 * Coerces an incoming contact `properties` record to the stored flat
 * string→string map: scalars pass through `String()`, null marks the key as
 * `removed` (the update path unsets it; create and batch have nothing to
 * unset). Invalid — for a precise 422 rather than silently storing bad
 * data — are nested objects/arrays, and values for a key registered as
 * 'number' that don't parse to a finite number, or as 'date' that don't read
 * as a date. A date is stored trimmed, as written, never rewritten.
 */
function coerceContactProperties(
  input: Record<string, unknown>,
  types: ContactPropertyTypes,
):
  | { ok: true; properties: Record<string, string>; removed: string[] }
  | { ok: false; message: string } {
  const out: Record<string, string> = {};
  const removed: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (value === null) {
      removed.push(key);
      continue;
    }
    if (typeof value === "object") {
      return { ok: false, message: "contact properties must be flat string or number values" };
    }
    const typed = storedPropertyValue(types.get(key.toLowerCase()), value);
    if (!typed.ok) {
      return {
        ok: false,
        message:
          typed.mustBe === "number"
            ? `property "${key}" must be a number`
            : `property "${key}" must be a date, such as 2026-01-08, 2026-01-08T10:30:00Z or Unix time`,
      };
    }
    if (typed.stored.length > CONTACT_PROPERTY_VALUE_MAX_LENGTH) {
      return {
        ok: false,
        message: `property "${key}" exceeds ${CONTACT_PROPERTY_VALUE_MAX_LENGTH} characters`,
      };
    }
    out[key] = typed.stored;
  }
  return { ok: true, properties: out, removed };
}

type WireContactPropertyValue =
  | { type: "string"; value: string }
  | { type: "number"; value: number }
  | { type: "date"; value: string };

/**
 * GET /contacts/{id} wire: each stored value wrapped as {type, value}, typed
 * per the team's registry. Unregistered keys, and number- or date-typed
 * values that no longer parse (typed after the value was stored), read as
 * strings.
 */
function wireContactProperties(
  map: Record<string, string>,
  types: ContactPropertyTypes,
): Record<string, WireContactPropertyValue> {
  const out: Record<string, WireContactPropertyValue> = {};
  for (const [key, value] of Object.entries(map)) {
    const type = types.get(key.toLowerCase());
    const num = type === "number" ? numericPropertyValue(value) : null;
    out[key] =
      num !== null
        ? { type: "number", value: num }
        : type === "date" && parsePropertyDate(value) !== null
          ? { type: "date", value }
          : { type: "string", value };
  }
  return out;
}

async function fetchSubscribeUrl(subscribeUrl: string): Promise<void> {
  const res = await fetch(subscribeUrl, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`SNS subscription confirmation failed: ${res.status}`);
}

const AUTH_FAILURES_PER_MINUTE = 20;

const MiB = 1024 * 1024;
export const DEFAULT_BODY_LIMIT_BYTES = 25 * MiB;
const MX_DELIVER_URL_PATH = `${MX_INGEST_PATH}${MX_DELIVER_PATH}`;

const bodyTooLarge = (maxBytes: number) => (c: Context) =>
  c.json(errorBody(413, "payload_too_large", `Request body exceeds ${maxBytes / MiB} MiB`), 413);

/**
 * Cloud sits behind Cloudflare only (the origin firewall admits nothing
 * else), so cf-connecting-ip is authoritative there; self-host reads the
 * socket. Null when unknowable (in-process requests) — never bucket those
 * together, or one shared bucket would throttle everyone.
 */
function clientIp(c: Context, isCloud: boolean): string | null {
  if (isCloud) return c.req.header("cf-connecting-ip") ?? null;
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

/** Page size of a Resend list when the request has no limit. */
export const DEFAULT_PAGE_LIMIT = 20;

export const KEYSET_LIST_DESCRIPTION =
  "Newest first, as on Resend, with cursor pagination: `after` takes the last id of a page and pages toward older items, `before` takes the first id and pages back toward newer ones.";

/**
 * Keyset pagination for the Resend list endpoints: limit 1-100 (default 20),
 * `after`/`before` cursors are item ids, rows newest first by (created_at, id)
 * as on Resend: `after` pages toward older items, `before` back toward newer.
 */
export async function keysetPage<R>(opts: {
  query: ListQuery;
  createdAt: AnyPgColumn;
  id: AnyPgColumn;
  /**
   * Resolves a cursor id to its sort key, scoped to the caller's team. "end"
   * is a cursor below every row: after it the page is empty, and before it
   * the page starts at the oldest row.
   */
  loadCursor: (id: string) => Promise<{ createdAt: Date; id: string } | "end" | undefined>;
  loadRows: (cond: SQL | undefined, orderBy: SQL[], take: number) => Promise<R[]>;
}): Promise<{ rows: R[]; hasMore: boolean } | "bad_cursor"> {
  const { query } = opts;
  const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
  const cursorId = query.before ?? query.after;
  const towardNewer = Boolean(query.before);
  let cond: SQL | undefined;
  if (cursorId) {
    const cur = await opts.loadCursor(cursorId);
    if (!cur) return "bad_cursor";
    if (cur !== "end") {
      cond = keysetCursorWhere(opts.createdAt, opts.id, cur.id, towardNewer ? "after" : "before");
    } else if (!towardNewer) {
      return { rows: [], hasMore: false };
    }
  }
  const dir = towardNewer ? asc : desc;
  // One extra row decides has_more without a count query.
  const fetched = await opts.loadRows(cond, [dir(opts.createdAt), dir(opts.id)], limit + 1);
  const hasMore = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  // `before` pages are fetched outward from the cursor; responses keep the list's order.
  if (query.before) rows.reverse();
  return { rows, hasMore };
}

/** keysetPage's contract over a list already in memory, kept in its own order. */
export function arrayPage<T extends { id: string }>(
  items: readonly T[],
  query: ListQuery,
): { rows: T[]; hasMore: boolean } | "bad_cursor" {
  const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
  const cursorId = query.before ?? query.after;
  let start = 0;
  let end = items.length;
  if (cursorId) {
    const at = items.findIndex((item) => item.id === cursorId);
    if (at < 0) return "bad_cursor";
    if (query.before) end = at;
    else start = at + 1;
  }
  if (query.before) {
    const from = Math.max(start, end - limit);
    return { rows: items.slice(from, end), hasMore: from > start };
  }
  return { rows: items.slice(start, start + limit), hasMore: start + limit < end };
}

/**
 * The SDK's Broadcast.status union is 'draft' | 'sent' | 'queued'; internal
 * scheduled/sending map to 'queued' at the wire. 'canceled' is a deliberate
 * superset extension (docs/resend-compatibility.md).
 */
function wireBroadcastStatus(status: string): string {
  return status === "scheduled" || status === "sending" ? "queued" : status;
}

/** Resend's opt_in/opt_out ⇄ our `subscribed` boolean (opt_in = subscribed). */
function wireSubscription(subscribed: boolean): "opt_in" | "opt_out" {
  return subscribed ? "opt_in" : "opt_out";
}

export function isUniqueViolation(err: unknown): boolean {
  let e: unknown = err;
  while (e instanceof Error) {
    if ((e as { code?: string }).code === "23505" || e.message.includes("duplicate key")) {
      return true;
    }
    e = e.cause;
  }
  return false;
}

function isForeignKeyViolation(err: unknown): boolean {
  let current: unknown = err;
  while (current instanceof Error) {
    if ((current as Error & { code?: string }).code === "23503") return true;
    current = current.cause;
  }
  return false;
}

/** ListContacts wire item, shared by GET /contacts and GET /segments/{id}/contacts. */
function contactListItem(r: typeof schema.contacts.$inferSelect) {
  return {
    id: r.id,
    email: r.email,
    first_name: r.firstName,
    last_name: r.lastName,
    created_at: r.createdAt.toISOString(),
    unsubscribed: r.unsubscribed,
  };
}

type ContactTopicRow = {
  id: string;
  name: string;
  description: string | null;
  subscription: "opt_in" | "opt_out";
  explicit: boolean;
  visibility: "public" | "private";
};

/**
 * Every topic of the team per contact, with the effective subscription (the
 * contact's explicit choice, else the topic's default) — two statements for
 * any number of contacts, so a page or a batch costs the same as one contact.
 */
async function loadContactTopicRows(
  db: Db,
  teamId: string,
  contactIds: readonly string[],
): Promise<Map<string, ContactTopicRow[]>> {
  const out = new Map<string, ContactTopicRow[]>();
  if (contactIds.length === 0) return out;
  const topics = await db
    .select({
      id: schema.topics.id,
      name: schema.topics.name,
      description: schema.topics.description,
      defaultSubscribed: schema.topics.defaultSubscribed,
      visibility: schema.topics.visibility,
    })
    .from(schema.topics)
    .where(eq(schema.topics.teamId, teamId))
    .orderBy(asc(schema.topics.createdAt), asc(schema.topics.id));
  const s = schema.contactTopicSubscriptions;
  const chosen = new Map<string, boolean>();
  if (topics.length > 0) {
    const subs = await db
      .select({ contactId: s.contactId, topicId: s.topicId, subscribed: s.subscribed })
      .from(s)
      .where(inArray(s.contactId, [...contactIds]));
    for (const row of subs) chosen.set(`${row.contactId}:${row.topicId}`, row.subscribed);
  }
  for (const contactId of contactIds) {
    out.set(
      contactId,
      topics.map((topic) => {
        const explicit = chosen.get(`${contactId}:${topic.id}`);
        return {
          id: topic.id,
          name: topic.name,
          description: topic.description,
          subscription: (explicit ?? topic.defaultSubscribed) ? "opt_in" : "opt_out",
          explicit: explicit !== undefined,
          visibility: topic.visibility,
        };
      }),
    );
  }
  return out;
}

/** List items plus the facets asked for; with none asked, exactly the Resend-shaped item. */
async function contactItems(
  db: Db,
  teamId: string,
  rows: readonly (typeof schema.contacts.$inferSelect)[],
  include: ReadonlySet<ContactInclude>,
) {
  const types = include.has("properties") ? await loadContactPropertyTypes(db, teamId) : null;
  const topics = include.has("topics")
    ? await loadContactTopicRows(
        db,
        teamId,
        rows.map((r) => r.id),
      )
    : null;
  return rows.map((r) => ({
    ...contactListItem(r),
    ...(types ? { properties: wireContactProperties(r.properties, types) } : {}),
    ...(topics ? { topics: topics.get(r.id) ?? [] } : {}),
  }));
}

/**
 * Team-global contact CRUD: one row per (team, lower(email)), enforced by the
 * contacts_team_email_idx unique index. The resend SDK (v6) reaches these
 * paths whenever audienceId is omitted; passing audienceId routes it to the
 * legacy /audiences/{id}/contacts aliases registered below, which run the
 * same operations (audiences are a pure alias of segments in resend v6).
 */
function registerContactRootRoutes(app: OpenAPIHono<Env>, deps: ApiDeps): void {
  const db = deps.db;
  const jsonErr = (description: string) => ({
    content: { "application/json": { schema: errorSchema } },
    description,
  });
  const t = schema.contacts;

  // The contact path segment may be the contact UUID or its email — the
  // resend SDK sends either, undistinguished. Email matching is
  // case-insensitive, mirroring the unique index.
  const teamContactWhere = (teamId: string, idOrEmail: string) =>
    and(
      eq(t.teamId, teamId),
      z.uuid().safeParse(idOrEmail).success
        ? eq(t.id, idOrEmail)
        : sql`lower(${t.email}) = ${idOrEmail.toLowerCase()}`,
    );

  const idParam = z.object({ id: z.string().min(1) });
  const eraseQuery = z.object({
    erase: z
      .enum(["true", "false"])
      .optional()
      .describe(
        "MillionSend extension. `true` also erases the address from email history, event payloads and API logs (a GDPR/LGPD erasure); by default the send log is kept and ages out with the team's retention window",
      ),
  });
  const membershipParams = z.object({ id: z.string().min(1), segmentId: z.uuid() });
  const audienceParams = z.object({ audienceId: z.uuid() });
  const audienceContactParams = z.object({ audienceId: z.uuid(), id: z.string().min(1) });

  const findContact = async (teamId: string, idOrEmail: string) =>
    (await db.select().from(t).where(teamContactWhere(teamId, idOrEmail)))[0];

  // Contact and suppression changes made through the API publish with this
  // provenance; the enqueue is optional, the reconcile sweep covers its absence.
  const contactEvents: ContactEventContext = {
    source: "api",
    enqueue: deps.enqueueWebhookDeliveries,
  };
  // A delete keeps the send log (it ages out with the team's retention window);
  // `erase=true` is the GDPR/LGPD path that also scrubs the address from email
  // history, event payloads and API logs. The scan is the worker's when a
  // queue is wired, so the request returns as soon as the row is gone.
  const eraseDeletedContact = async (teamId: string, address: string): Promise<void> => {
    if (deps.enqueueRecipientErase) await deps.enqueueRecipientErase(teamId, address);
    else await eraseRecipient(db, teamId, address);
  };
  const contactDetailWire = (
    contact: typeof schema.contacts.$inferSelect,
    types: ContactPropertyTypes,
  ) => ({
    ...contactListItem(contact),
    object: "contact" as const,
    properties: wireContactProperties(contact.properties, types),
  });

  /**
   * The team's own segments among `ids` as id→name; unknown/foreign ids are
   * absent. The names feed activity-timeline snapshots.
   */
  const teamSegmentNames = async (teamId: string, ids: string[]): Promise<Map<string, string>> => {
    if (ids.length === 0) return new Map();
    const owned = await db
      .select({ id: schema.segments.id, name: schema.segments.name })
      .from(schema.segments)
      .where(and(eq(schema.segments.teamId, teamId), inArray(schema.segments.id, ids)));
    return new Map(owned.map((s) => [s.id, s.name]));
  };

  const teamTopicInfo = async (
    teamId: string,
    ids: string[],
  ): Promise<Map<string, { name: string; defaultSubscribed: boolean }>> => {
    if (ids.length === 0) return new Map();
    const owned = await db
      .select({
        id: schema.topics.id,
        name: schema.topics.name,
        defaultSubscribed: schema.topics.defaultSubscribed,
      })
      .from(schema.topics)
      .where(and(eq(schema.topics.teamId, teamId), inArray(schema.topics.id, ids)));
    return new Map(
      owned.map((r) => [r.id, { name: r.name, defaultSubscribed: r.defaultSubscribed }]),
    );
  };

  /**
   * Full-ownership variants: the map when every id is the team's own, else
   * null — truthy on ownership, so boolean call sites read the same.
   */
  const ownsSegments = async (teamId: string, ids: string[]) => {
    const owned = await teamSegmentNames(teamId, ids);
    return ids.every((id) => owned.has(id)) ? owned : null;
  };

  const ownsTopics = async (teamId: string, ids: string[]) => {
    const owned = await teamTopicInfo(teamId, ids);
    return ids.every((id) => owned.has(id)) ? owned : null;
  };

  // "validation_error" for 409 (not "conflict"): the name must be a
  // RESEND_ERROR_CODE_KEY member for SDK clients.
  type BatchItemError = {
    ok: false;
    status: 403 | 404 | 409 | 422;
    name: string;
    message: string;
  };
  type BatchItemResult =
    | { ok: true; id: string; status: "created" | "updated" | "skipped" }
    | BatchItemError;
  type ContactConflictMode = "error" | "skip" | "upsert";

  /** One write per lower(email) — the key of the contacts unique index. */
  type BatchContactRow = {
    indices: number[];
    key: string;
    email: string;
    firstName: string | undefined;
    lastName: string | undefined;
    unsubscribed: boolean | undefined;
    properties: Record<string, string>;
    segmentIds: Set<string>;
    topicSubs: Map<string, boolean>;
  };

  const topicActivity = (
    teamId: string,
    contactId: string,
    topicId: string,
    subscribed: boolean,
    name: string | undefined,
  ): ContactActivityRow => ({
    teamId,
    contactId,
    type: subscribed ? "topic_opt_in" : "topic_opt_out",
    data: { topicId, name: name ?? null },
  });

  /**
   * Batch write shared by POST /contacts/batch and POST /contacts (a one-item
   * strict batch). Results align with `items` by index; an item handed in as
   * an error (wire-shape failure) passes through untouched. Strict mode
   * returns before the first write when any item failed, so the caller can
   * answer with that item's status; unattempted items are then undefined.
   *
   * SECURITY: segment/topic associations are validated against the caller's
   * team before anything is written — a foreign id must not link a contact
   * into another team's segment or topic. Contacts + associations commit in
   * one transaction, so a rejected association never leaves a bare contact
   * behind.
   *
   * Conflicts are classified from a pre-select that is not serializable with
   * concurrent writers: a contact created (or a segment/topic deleted) in
   * between fails the transaction with a unique/FK violation, and the batch is
   * re-classified against the new state — so the item lands as a conflict or
   * not-found, never as a 500.
   *
   * A plan's contact cap applies to inserts only: past it every new contact
   * fails as plan_limit_reached while existing ones still update or skip.
   */
  const batchContactsOp = async (
    teamId: string,
    items: (CreateContactRequest | BatchItemError)[],
    opts: { onConflict: ContactConflictMode; strict: boolean; plan: ApiKeyAuth["plan"] },
  ): Promise<(BatchItemResult | undefined)[]> => {
    const { onConflict, strict, plan } = opts;
    const results: (BatchItemResult | undefined)[] = items.map(() => undefined);
    const types = await loadContactPropertyTypes(db, teamId);
    const rows = new Map<string, BatchContactRow>();
    for (const [i, item] of items.entries()) {
      if ("ok" in item) {
        results[i] = item;
        continue;
      }
      let properties: Record<string, string> = {};
      if (item.properties !== undefined) {
        const coerced = coerceContactProperties(item.properties, types);
        if (!coerced.ok) {
          results[i] = {
            ok: false,
            status: 422,
            name: "validation_error",
            message: coerced.message,
          };
          continue;
        }
        properties = coerced.properties;
      }
      const key = item.email.toLowerCase();
      const segmentIds = new Set((item.segments ?? []).map((s) => s.id));
      // A topic repeated in the payload: the last entry wins, matching the
      // upsert semantics of PATCH /contacts/{id}/topics.
      const topicSubs = new Map(
        (item.topics ?? []).map((e) => [e.id, e.subscription === "opt_in"]),
      );
      const prior = rows.get(key);
      if (!prior) {
        rows.set(key, {
          indices: [i],
          key,
          email: item.email,
          firstName: item.first_name,
          lastName: item.last_name,
          unsubscribed: item.unsubscribed,
          properties,
          segmentIds,
          topicSubs,
        });
        continue;
      }
      if (onConflict === "error") {
        results[i] = {
          ok: false,
          status: 422,
          name: "validation_error",
          message: "Duplicate email in batch",
        };
        continue;
      }
      // skip: the first occurrence wins; upsert: collapse — later scalars
      // override, associations union.
      prior.indices.push(i);
      if (onConflict === "upsert") {
        if (item.first_name !== undefined) prior.firstName = item.first_name;
        if (item.last_name !== undefined) prior.lastName = item.last_name;
        if (item.unsubscribed !== undefined) prior.unsubscribed = item.unsubscribed;
        Object.assign(prior.properties, properties);
        for (const id of segmentIds) prior.segmentIds.add(id);
        for (const [id, sub] of topicSubs) prior.topicSubs.set(id, sub);
      }
    }

    const fail = (row: BatchContactRow, error: BatchItemError) => {
      for (const i of row.indices) results[i] = error;
    };
    const succeed = (
      row: BatchContactRow,
      id: string,
      status: "created" | "updated" | "skipped",
    ) => {
      for (const [n, i] of row.indices.entries()) {
        results[i] = { ok: true, id, status: n > 0 && onConflict === "skip" ? "skipped" : status };
      }
    };
    const notFound = (message: string): BatchItemError => ({
      ok: false,
      status: 404,
      name: "not_found",
      message,
    });
    // Checked once, outside the retries: it may wait on DNS. Only a new
    // contact is refused; a stored one still skips or upserts.
    const candidates = [...rows.values()];
    const undeliverable = new Map<BatchContactRow, UndeliverableRecipient>();
    for (const hit of await undeliverableRecipients(candidates.map((r) => r.email))) {
      const row = candidates[hit.index];
      if (row) undeliverable.set(row, hit);
    }

    for (let attempt = 0; ; attempt++) {
      const pending = [...rows.values()].filter((r) => results[r.indices[0] ?? -1] === undefined);
      const segmentNames = await teamSegmentNames(teamId, [
        ...new Set(pending.flatMap((r) => [...r.segmentIds])),
      ]);
      const topicInfo = await teamTopicInfo(teamId, [
        ...new Set(pending.flatMap((r) => [...r.topicSubs.keys()])),
      ]);
      const existing =
        pending.length === 0
          ? []
          : await db
              .select({
                id: t.id,
                email: t.email,
                firstName: t.firstName,
                lastName: t.lastName,
                unsubscribed: t.unsubscribed,
                properties: t.properties,
              })
              .from(t)
              .where(
                and(
                  eq(t.teamId, teamId),
                  inArray(
                    sql`lower(${t.email})`,
                    pending.map((r) => r.key),
                  ),
                ),
              );
      const existingByKey = new Map(existing.map((e) => [e.email.toLowerCase(), e]));
      const inserts: BatchContactRow[] = [];
      const updates: { row: BatchContactRow; found: (typeof existing)[number] }[] = [];
      for (const row of pending) {
        if ([...row.segmentIds].some((id) => !segmentNames.has(id))) {
          fail(row, notFound("Segment not found"));
        } else if ([...row.topicSubs.keys()].some((id) => !topicInfo.has(id))) {
          fail(row, notFound("Topic not found"));
        } else {
          const found = existingByKey.get(row.key);
          // Refused before the plan-room check, so it never uses up room.
          const hit = found ? undefined : undeliverable.get(row);
          if (hit) {
            fail(row, {
              ok: false,
              status: 422,
              name: "validation_error",
              message: undeliverableRecipientMessage(hit),
            });
          } else if (!found) inserts.push(row);
          else if (onConflict === "error") {
            fail(row, {
              ok: false,
              status: 409,
              name: "validation_error",
              message: "Contact already exists",
            });
          } else if (onConflict === "skip") succeed(row, found.id, "skipped");
          else updates.push({ row, found });
        }
      }
      if (inserts.length > 0) {
        const room = await contactRoom(db, teamId, plan, deps.isCloud);
        if (room !== null && inserts.length > room) {
          const limit = PLAN_CONTACT_LIMIT[plan];
          for (const row of inserts) {
            fail(row, {
              ok: false,
              status: 403,
              name: "plan_limit_reached",
              message: `Your plan allows up to ${limit} contacts`,
            });
          }
          inserts.length = 0;
        }
      }
      if (strict && results.some((r) => r !== undefined && !r.ok)) return results;
      if (inserts.length === 0 && updates.length === 0) return results;

      try {
        const written = await db.transaction(async (tx) => {
          const idByKey = new Map<string, string>();
          if (inserts.length > 0) {
            const created = await tx
              .insert(t)
              .values(
                inserts.map((row) => ({
                  teamId,
                  email: row.email,
                  firstName: row.firstName ?? null,
                  lastName: row.lastName ?? null,
                  unsubscribed: row.unsubscribed ?? false,
                  ...(row.unsubscribed ? { unsubscribedAt: new Date() } : {}),
                  properties: row.properties,
                })),
              )
              .returning({ id: t.id, email: t.email });
            for (const c of created) idByKey.set(c.email.toLowerCase(), c.id);
          }
          const updatedSnapshots: ContactSnapshot[] = [];
          for (const { row, found } of updates) {
            // A batch never re-subscribes anyone: unsubscribed:false on an
            // opted-out contact is ignored, and the retained one-click
            // suppression stays. Re-subscribing is the explicit PATCH.
            const unsubscribe = row.unsubscribed === true && !found.unsubscribed;
            idByKey.set(row.key, found.id);
            // A row restating what is stored is not written: updated_at stays,
            // no contact.updated fires. The item still reports "updated" and
            // its segments/topics are still applied below.
            const dirty =
              (row.firstName !== undefined && row.firstName !== found.firstName) ||
              (row.lastName !== undefined && row.lastName !== found.lastName) ||
              unsubscribe ||
              contactPropertiesChange(found.properties, row.properties);
            if (!dirty) continue;
            const [snapshot] = await tx
              .update(t)
              .set({
                updatedAt: new Date(),
                ...(row.firstName !== undefined ? { firstName: row.firstName } : {}),
                ...(row.lastName !== undefined ? { lastName: row.lastName } : {}),
                ...(unsubscribe ? { unsubscribed: true, unsubscribedAt: new Date() } : {}),
                ...(Object.keys(row.properties).length > 0
                  ? { properties: sql`${t.properties} || ${JSON.stringify(row.properties)}::jsonb` }
                  : {}),
              })
              .where(and(eq(t.id, found.id), eq(t.teamId, teamId)))
              .returning(contactSnapshotColumns);
            if (snapshot) updatedSnapshots.push(snapshot);
          }
          const writtenRows = [...inserts, ...updates.map((u) => u.row)].map((row) => {
            const id = idByKey.get(row.key);
            if (!id) throw new Error("contact write returned no row");
            return { row, id };
          });
          const m = schema.segmentMembers;
          const memberValues = writtenRows.flatMap(({ row, id }) =>
            [...row.segmentIds].map((segmentId) => ({ segmentId, contactId: id })),
          );
          // Idempotent: `returning` lists only first joins, so the timeline
          // records those alone.
          const added =
            memberValues.length === 0
              ? []
              : await tx
                  .insert(m)
                  .values(memberValues)
                  .onConflictDoNothing()
                  .returning({ segmentId: m.segmentId, contactId: m.contactId });
          const s = schema.contactTopicSubscriptions;
          const updatedIds = updates.map((u) => u.found.id);
          // Effective state before the upsert (explicit row, else the topic's
          // default) — the timeline records only real transitions.
          const prior =
            updatedIds.length === 0 || topicInfo.size === 0
              ? []
              : await tx
                  .select({ contactId: s.contactId, topicId: s.topicId, subscribed: s.subscribed })
                  .from(s)
                  .where(
                    and(
                      inArray(s.contactId, updatedIds),
                      inArray(s.topicId, [...topicInfo.keys()]),
                    ),
                  );
          const subValues = writtenRows.flatMap(({ row, id }) =>
            [...row.topicSubs].map(([topicId, subscribed]) => ({
              contactId: id,
              topicId,
              subscribed,
            })),
          );
          if (subValues.length > 0) {
            await tx
              .insert(s)
              .values(subValues)
              .onConflictDoUpdate({
                target: [s.contactId, s.topicId],
                set: { subscribed: sql`excluded.subscribed`, updatedAt: new Date() },
                setWhere: sql`${s.subscribed} is distinct from excluded.subscribed`,
              });
          }
          return { writtenRows, added, prior, updatedSnapshots };
        });

        const activity: ContactActivityRow[] = [];
        const priorSubs = new Map(
          written.prior.map((p) => [`${p.contactId}:${p.topicId}`, p.subscribed]),
        );
        const updatedBy = new Map(updates.map((u) => [u.found.id, u]));
        for (const { row, id } of written.writtenRows) {
          const update = updatedBy.get(id);
          if (!update) {
            succeed(row, id, "created");
            activity.push({ teamId, contactId: id, type: "contact_created" });
            for (const [topicId, subscribed] of row.topicSubs) {
              activity.push(
                topicActivity(teamId, id, topicId, subscribed, topicInfo.get(topicId)?.name),
              );
            }
            continue;
          }
          succeed(row, id, "updated");
          if (row.unsubscribed === true && !update.found.unsubscribed) {
            activity.push({ teamId, contactId: id, type: "unsubscribed" });
          }
          for (const [topicId, subscribed] of row.topicSubs) {
            const before =
              priorSubs.get(`${id}:${topicId}`) ?? topicInfo.get(topicId)?.defaultSubscribed;
            if (before !== subscribed) {
              activity.push(
                topicActivity(teamId, id, topicId, subscribed, topicInfo.get(topicId)?.name),
              );
            }
          }
        }
        for (const a of written.added) {
          activity.push({
            teamId,
            contactId: a.contactId,
            type: "segment_added",
            data: { segmentId: a.segmentId, name: segmentNames.get(a.segmentId) ?? null },
          });
        }
        await recordContactActivity(db, activity, contactEvents);
        await emitContactEvents(db, {
          teamId,
          events: written.updatedSnapshots.map((contact) => ({
            type: "contact.updated" as const,
            contact,
          })),
          ctx: contactEvents,
        });
        return results;
      } catch (err) {
        if (attempt < 2 && (isUniqueViolation(err) || isForeignKeyViolation(err))) continue;
        throw err;
      }
    }
  };

  /** Creation shared by POST /contacts and its legacy audiences alias. */
  const createContactOp = async (
    teamId: string,
    plan: ApiKeyAuth["plan"],
    body: CreateContactRequest,
  ): Promise<BatchItemResult> => {
    const [result] = await batchContactsOp(teamId, [body], {
      onConflict: "error",
      strict: true,
      plan,
    });
    if (!result) throw new Error("contact batch returned no result");
    return result;
  };

  /** Update shared by PATCH /contacts/{id} and its legacy audiences alias. */
  const updateContactOp = async (
    teamId: string,
    idOrEmail: string,
    body: z.infer<typeof updateContactRequestSchema>,
  ): Promise<{ invalid: string } | { id: string } | undefined> => {
    let incoming: { properties: Record<string, string>; removed: string[] } | undefined;
    if (body.properties !== undefined) {
      const coerced = coerceContactProperties(
        body.properties,
        await loadContactPropertyTypes(db, teamId),
      );
      if (!coerced.ok) return { invalid: coerced.message };
      incoming = coerced;
    }
    // Read the row first: a PATCH restating the current state is not written,
    // so updated_at stays put, no contact.updated fires and the timeline only
    // records real flips. Properties are merged, so the stored-map cap is
    // checked against the merged key set.
    const [before] = await db
      .select({ ...contactSnapshotColumns, properties: t.properties })
      .from(t)
      .where(teamContactWhere(teamId, idOrEmail));
    if (!before) return undefined;
    let properties: SQL | undefined;
    if (incoming) {
      const keys = new Set(Object.keys(before.properties));
      for (const key of incoming.removed) keys.delete(key);
      for (const key of Object.keys(incoming.properties)) keys.add(key);
      if (keys.size > CONTACT_PROPERTY_MAX_KEYS) {
        return { invalid: `at most ${CONTACT_PROPERTY_MAX_KEYS} properties` };
      }
      if (Object.keys(incoming.properties).length > 0 || incoming.removed.length > 0) {
        properties = sql`(${t.properties} || ${JSON.stringify(incoming.properties)}::jsonb)`;
        for (const key of incoming.removed) properties = sql`${properties} - ${key}::text`;
      }
    }
    const dirty =
      (body.first_name !== undefined && body.first_name !== before.firstName) ||
      (body.last_name !== undefined && body.last_name !== before.lastName) ||
      (body.unsubscribed !== undefined && body.unsubscribed !== before.unsubscribed) ||
      (incoming !== undefined &&
        contactPropertiesChange(before.properties, incoming.properties, incoming.removed));
    const row = dirty
      ? (
          await db
            .update(t)
            .set({
              updatedAt: new Date(),
              ...(body.first_name !== undefined ? { firstName: body.first_name } : {}),
              ...(body.last_name !== undefined ? { lastName: body.last_name } : {}),
              ...(body.unsubscribed !== undefined
                ? {
                    unsubscribed: body.unsubscribed,
                    unsubscribedAt: body.unsubscribed ? new Date() : null,
                  }
                : {}),
              ...(properties !== undefined ? { properties } : {}),
            })
            .where(teamContactWhere(teamId, idOrEmail))
            .returning(contactSnapshotColumns)
        )[0]
      : before;
    // Only this explicit re-subscribe lifts the retained one-click opt-out;
    // creating or importing the address again leaves it in place.
    if (row && body.unsubscribed === false) {
      const dropped = await clearUnsubscribeSuppression(db, teamId, row.email);
      await emitSuppressionEvents(db, {
        teamId,
        type: "suppression.removed",
        rows: dropped,
        source: contactEvents.source,
        enqueue: contactEvents.enqueue,
      });
    }
    if (row && body.unsubscribed !== undefined && before.unsubscribed !== body.unsubscribed) {
      await recordContactActivity(
        db,
        {
          teamId,
          contactId: row.id,
          type: body.unsubscribed ? "unsubscribed" : "resubscribed",
        },
        contactEvents,
      );
    }
    if (row && dirty) {
      await emitContactEvents(db, {
        teamId,
        events: [{ type: "contact.updated", contact: row }],
        ctx: contactEvents,
      });
    }
    return row;
  };

  const deleteContactOp = async (teamId: string, idOrEmail: string, erase: boolean) => {
    const row = (
      await db
        .delete(t)
        .where(teamContactWhere(teamId, idOrEmail))
        .returning(contactSnapshotColumns)
    )[0];
    if (row) {
      await markSegmentsStale(db, { teamId });
      await emitContactEvents(db, {
        teamId,
        events: [{ type: "contact.deleted", contact: row, erased: erase }],
        ctx: contactEvents,
      });
      if (erase) await eraseDeletedContact(teamId, row.email);
    }
    return row;
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts",
      request: {
        body: { content: { "application/json": { schema: createContactRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: contactIdResponseSchema } },
          description: "Contact created",
        },
        403: jsonErr("Plan limit reached"),
        404: jsonErr("Unknown segment or topic"),
        409: jsonErr("Contact already exists"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const result = await createContactOp(auth.teamId, auth.plan, c.req.valid("json"));
      if (!result.ok) {
        return c.json(errorBody(result.status, result.name, result.message), result.status);
      }
      return c.json({ object: "contact" as const, id: result.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts/batch/get",
      summary: "Read contacts in bulk",
      description:
        "MillionSend extension: returns up to 1000 contacts by id or by email address in one " +
        "request, in request order, optionally with their properties and topic subscriptions. " +
        "Entries that match no contact are listed under `missing` instead of failing the call. " +
        "One call counts as one request against the rate limit.",
      request: {
        body: { content: { "application/json": { schema: batchGetContactsRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: batchGetContactsResponseSchema } },
          description: "The contacts found, and the entries that matched none",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const body = c.req.valid("json");
      const ids = body.contacts.flatMap((r) => (r.id === undefined ? [] : [r.id]));
      const emails = body.contacts.flatMap((r) =>
        r.email === undefined ? [] : [r.email.toLowerCase()],
      );
      const matches = [
        ...(ids.length > 0 ? [inArray(t.id, ids)] : []),
        ...(emails.length > 0 ? [inArray(sql`lower(${t.email})`, emails)] : []),
      ];
      const rows =
        matches.length === 0
          ? []
          : await db
              .select()
              .from(t)
              .where(and(eq(t.teamId, auth.teamId), or(...matches)));
      const byId = new Map(rows.map((r) => [r.id, r]));
      const byEmail = new Map(rows.map((r) => [r.email.toLowerCase(), r]));
      const found: typeof rows = [];
      const missing: { index: number; id?: string; email?: string }[] = [];
      body.contacts.forEach((ref, index) => {
        const row =
          ref.id !== undefined ? byId.get(ref.id) : byEmail.get((ref.email ?? "").toLowerCase());
        if (row) found.push(row);
        else if (ref.id !== undefined) missing.push({ index, id: ref.id });
        else missing.push({ index, email: ref.email ?? "" });
      });
      const items = await contactItems(db, auth.teamId, found, new Set(body.include ?? []));
      return c.json(
        {
          object: "list" as const,
          data: items.map((item) => ({ object: "contact" as const, ...item })),
          missing,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts/batch/remove",
      summary: "Delete contacts in bulk",
      description:
        "MillionSend extension (Resend deletes contacts one at a time): deletes up to 1000 contacts " +
        "by id or by email address in one request and lists the rows actually deleted; unknown ids " +
        "or addresses are skipped. Emails stay in the log; `erase: true` also scrubs each address " +
        "from email history, event payloads and API logs, like DELETE /contacts/{id}?erase=true.",
      request: {
        body: { content: { "application/json": { schema: batchRemoveContactsRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: batchRemoveContactsResponseSchema } },
          description: "The contacts that were deleted",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const body = c.req.valid("json");
      const match =
        body.ids !== undefined
          ? inArray(t.id, body.ids)
          : inArray(
              sql`lower(${t.email})`,
              (body.emails ?? []).map((e) => e.toLowerCase()),
            );
      const rows = await db
        .delete(t)
        .where(and(eq(t.teamId, auth.teamId), match))
        .returning(contactSnapshotColumns);
      if (rows.length > 0) await markSegmentsStale(db, { teamId: auth.teamId });
      await emitContactEvents(db, {
        teamId: auth.teamId,
        events: rows.map((contact) => ({
          type: "contact.deleted" as const,
          contact,
          erased: body.erase === true,
        })),
        ctx: contactEvents,
      });
      if (body.erase) for (const row of rows) await eraseDeletedContact(auth.teamId, row.email);
      return c.json(
        {
          data: rows.map((r) => ({
            object: "contact" as const,
            contact: r.id,
            deleted: true as const,
          })),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts/batch",
      summary: "Create contacts in bulk",
      description:
        "MillionSend extension: creates up to 1000 contacts in one request (Resend imports " +
        "contacts only via CSV). Each item is a CreateContactRequest. `on_conflict` decides what " +
        "happens to an email that already belongs to a contact — `error` (default), `skip`, or " +
        "`upsert`. An upsert updates `first_name`/`last_name` only when provided, merges " +
        "`properties` (provided keys overwrite), adds `segments` and upserts `topics`. " +
        "`unsubscribed: true` opts the contact out; `unsubscribed: false` on an already " +
        "unsubscribed contact is ignored — a batch never re-subscribes anyone, that stays an " +
        "explicit PATCH /contacts/{id}. The `x-batch-validation` header picks strict (default, " +
        "all-or-nothing) or permissive (valid subset written, failures listed in `errors`).",
      request: {
        query: batchContactsQuerySchema,
        headers: batchContactsHeadersSchema,
        body: { content: { "application/json": { schema: batchContactsRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: batchContactsResponseSchema } },
          description: "Batch processed",
        },
        403: jsonErr("Plan limit reached (strict mode)"),
        404: jsonErr("Unknown segment or topic (strict mode)"),
        409: jsonErr("Contact already exists (strict mode, on_conflict=error)"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const strict = c.req.valid("header")["x-batch-validation"] !== "permissive";
      const { on_conflict } = c.req.valid("query");
      const items = c.req.valid("json").map((raw): CreateContactRequest | BatchItemError => {
        const parsed = createContactRequestSchema.safeParse(raw);
        return parsed.success
          ? parsed.data
          : {
              ok: false,
              status: 422,
              name: "validation_error",
              message: validationMessage(parsed.error),
            };
      });
      const results = await batchContactsOp(auth.teamId, items, {
        onConflict: on_conflict,
        strict,
        plan: auth.plan,
      });
      if (strict) {
        const index = results.findIndex((r) => r !== undefined && !r.ok);
        const failed = results[index];
        if (failed && !failed.ok) {
          return c.json(
            errorBody(failed.status, failed.name, `contacts.${index}: ${failed.message}`),
            failed.status,
          );
        }
      }
      const data: z.infer<typeof batchContactsResponseSchema>["data"] = [];
      const errors: { index: number; statusCode: number; name: string; message: string }[] = [];
      const counts = { created: 0, updated: 0, skipped: 0, failed: 0 };
      for (const [index, r] of results.entries()) {
        if (!r) throw new Error(`contact batch left item ${index} unresolved`);
        if (r.ok) {
          data.push({ object: "contact", index, id: r.id, status: r.status });
          counts[r.status]++;
        } else {
          errors.push({ index, statusCode: r.status, name: r.name, message: r.message });
          counts.failed++;
        }
      }
      return c.json({ data, counts, ...(strict ? {} : { errors }) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/contacts",
      description: KEYSET_LIST_DESCRIPTION,
      request: { query: listContactsQuerySchema },
      responses: {
        200: {
          content: { "application/json": { schema: listContactsResponseSchema } },
          description: "Contacts",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const query = c.req.valid("query");
      const page = await keysetPage({
        query,
        createdAt: t.createdAt,
        id: t.id,
        loadCursor: async (id) =>
          (
            await db
              .select({ createdAt: t.createdAt, id: t.id })
              .from(t)
              .where(and(eq(t.id, id), eq(t.teamId, auth.teamId)))
          )[0],
        loadRows: (cond, orderBy, take) =>
          db
            .select()
            .from(t)
            .where(and(eq(t.teamId, auth.teamId), cond))
            .orderBy(...orderBy)
            .limit(take),
      });
      if (page === "bad_cursor") {
        return c.json(
          errorBody(
            422,
            "validation_error",
            "invalid pagination cursor: after and before take the id of an item this list returned",
          ),
          422,
        );
      }
      return c.json(
        {
          object: "list" as const,
          data: await contactItems(db, auth.teamId, page.rows, parseContactInclude(query.include)),
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/contacts/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: getContactResponseSchema } },
          description: "Contact",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const contact = await findContact(auth.teamId, c.req.valid("param").id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json(
        contactDetailWire(contact, await loadContactPropertyTypes(db, auth.teamId)),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/contacts/{id}",
      request: {
        params: idParam,
        body: { content: { "application/json": { schema: updateContactRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: contactIdResponseSchema } },
          description: "Contact updated",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const row = await updateContactOp(auth.teamId, c.req.valid("param").id, c.req.valid("json"));
      if (row && "invalid" in row) {
        return c.json(errorBody(422, "validation_error", row.invalid), 422);
      }
      if (!row) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json({ object: "contact" as const, id: row.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/contacts/{id}",
      description:
        "Deletes the contact and its segment memberships. Its emails stay in the log; pass `erase=true` to also scrub the address from email history, event payloads and API logs.",
      request: { params: idParam, query: eraseQuery },
      responses: {
        200: {
          content: { "application/json": { schema: removeContactResponseSchema } },
          description: "Contact deleted",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const row = await deleteContactOp(
        auth.teamId,
        c.req.valid("param").id,
        c.req.valid("query").erase === "true",
      );
      if (!row) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json({ object: "contact" as const, contact: row.id, deleted: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts/{id}/preferences-link",
      summary: "Mint a preference-center link for a contact",
      description:
        "MillionSend extension. Returns the contact's hosted preferences URL, the same page the " +
        "unsubscribe links in their emails open, so a product settings screen can deep-link into " +
        "it. The page lists the team's public topics and carries the global unsubscribe. The link " +
        "is a signed, contact-scoped capability with no expiry: anyone holding it can change that " +
        "contact's preferences, so hand it only to the contact.",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: contactPreferencesLinkResponseSchema } },
          description: "The contact's preference page URL",
        },
        404: jsonErr("Not found"),
        422: jsonErr("APP_BASE_URL or the encryption key is not configured"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      if (!deps.appBaseUrl || !deps.unsubscribeSecretKey) {
        return c.json(
          errorBody(
            422,
            "validation_error",
            "APP_BASE_URL and MASTER_ENCRYPTION_KEY must be set to mint preference links",
          ),
          422,
        );
      }
      const contact = await findContact(auth.teamId, c.req.valid("param").id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      const url = buildUnsubscribeUrl(
        deps.unsubscribeBaseUrl ?? deps.appBaseUrl,
        makeUnsubscribeToken({ contactId: contact.id, secretKey: deps.unsubscribeSecretKey }),
      );
      return c.json({ object: "preferences_link" as const, contact: contact.id, url }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/contacts/{id}/topics",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: listContactTopicsResponseSchema } },
          description:
            "Every topic of the team with the contact's effective subscription and whether it was chosen explicitly",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const contact = await findContact(auth.teamId, c.req.valid("param").id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      const rows =
        (await loadContactTopicRows(db, auth.teamId, [contact.id])).get(contact.id) ?? [];
      return c.json({ object: "list" as const, data: rows, has_more: false as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/contacts/{id}/topics",
      request: {
        params: idParam,
        body: {
          content: { "application/json": { schema: updateContactTopicsRequestSchema } },
        },
      },
      responses: {
        200: {
          content: { "application/json": { schema: updateContactTopicsResponseSchema } },
          description: "Contact topic subscriptions updated",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      // One entry per topic, the last one winning: an upsert may not reach
      // the same row twice.
      const entries = [...new Map(c.req.valid("json").map((e) => [e.id, e])).values()];
      const contact = await findContact(auth.teamId, id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      if (entries.length === 0) return c.json({ id: contact.id }, 200);

      // Topics are teamId-scoped: a subscription may only target one this
      // team owns, or a caller could write rows against another team's topic.
      const topicIds = entries.map((e) => e.id);
      const topicInfo = await ownsTopics(auth.teamId, topicIds);
      if (!topicInfo) {
        return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      }

      // Effective state before the write (explicit row, else the topic's
      // default) — the timeline records only real transitions.
      const s = schema.contactTopicSubscriptions;
      const prior = new Map(
        (
          await db
            .select({ topicId: s.topicId, subscribed: s.subscribed })
            .from(s)
            .where(and(eq(s.contactId, contact.id), inArray(s.topicId, topicIds)))
        ).map((r) => [r.topicId, r.subscribed]),
      );

      await db
        .insert(schema.contactTopicSubscriptions)
        .values(
          entries.map((e) => ({
            contactId: contact.id,
            topicId: e.id,
            subscribed: e.subscription === "opt_in",
          })),
        )
        .onConflictDoUpdate({
          target: [
            schema.contactTopicSubscriptions.contactId,
            schema.contactTopicSubscriptions.topicId,
          ],
          set: {
            subscribed: sql`excluded.subscribed`,
            updatedAt: new Date(),
          },
        });

      const changed: ContactActivityRow[] = [];
      for (const e of entries) {
        const topic = topicInfo.get(e.id);
        if (!topic) continue;
        const next = e.subscription === "opt_in";
        if ((prior.get(e.id) ?? topic.defaultSubscribed) !== next) {
          changed.push({
            teamId: auth.teamId,
            contactId: contact.id,
            type: next ? "topic_opt_in" : "topic_opt_out",
            data: { topicId: e.id, name: topic.name },
          });
        }
      }
      await recordContactActivity(db, changed, contactEvents);
      return c.json({ id: contact.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/contacts/{id}/segments/{segmentId}",
      request: { params: membershipParams },
      responses: {
        200: {
          content: { "application/json": { schema: addContactSegmentResponseSchema } },
          description: "Contact added to the segment",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id, segmentId } = c.req.valid("param");
      const contact = await findContact(auth.teamId, id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      // SECURITY: the segment must be the team's own, or this would write a
      // membership into another team's segment.
      const segmentNames = await ownsSegments(auth.teamId, [segmentId]);
      if (!segmentNames) {
        return c.json(errorBody(404, "not_found", "Segment not found"), 404);
      }
      // Idempotent: re-adding an existing member succeeds without a new row;
      // `returning` is empty then, so the timeline records only first joins.
      const [added] = await db
        .insert(schema.segmentMembers)
        .values({ segmentId, contactId: contact.id })
        .onConflictDoNothing()
        .returning({ contactId: schema.segmentMembers.contactId });
      if (added) {
        await recordContactActivity(db, {
          teamId: auth.teamId,
          contactId: contact.id,
          type: "segment_added",
          data: { segmentId, name: segmentNames.get(segmentId) ?? null },
        });
      }
      return c.json({ id: contact.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/contacts/{id}/segments/{segmentId}",
      request: { params: membershipParams },
      responses: {
        200: {
          content: { "application/json": { schema: removeContactSegmentResponseSchema } },
          description: "Contact removed from the segment",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id, segmentId } = c.req.valid("param");
      const contact = await findContact(auth.teamId, id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      // No team check on the segment: membership rows only ever link same-team
      // pairs, so a foreign segmentId matches no row and 404s below.
      const m = schema.segmentMembers;
      const [removed] = await db
        .delete(m)
        .where(and(eq(m.segmentId, segmentId), eq(m.contactId, contact.id)))
        .returning({ segmentId: m.segmentId });
      if (!removed) {
        return c.json(errorBody(404, "not_found", "Contact is not a member of this segment"), 404);
      }
      await markSegmentsStale(db, { segmentId });
      // A membership row existed, so the segment is the team's own (rows only
      // ever link same-team pairs); fetch its name for the timeline snapshot.
      const [segment] = await db
        .select({ name: schema.segments.name })
        .from(schema.segments)
        .where(eq(schema.segments.id, segmentId));
      await recordContactActivity(db, {
        teamId: auth.teamId,
        contactId: contact.id,
        type: "segment_removed",
        data: { segmentId, name: segment?.name ?? null },
      });
      return c.json({ id: contact.id, audienceId: segmentId, deleted: true as const }, 200);
    },
  );

  // Legacy audiences aliases (resend v6: contacts.create/get/update/remove
  // with audienceId). An audience IS a segment; the create alias additionally
  // joins the new contact to it, and the read/write aliases only require the
  // audience to exist for the team before running the same operations.
  app.openapi(
    createRoute({
      method: "post",
      path: "/audiences/{audienceId}/contacts",
      request: {
        params: audienceParams,
        body: { content: { "application/json": { schema: createContactRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: contactIdResponseSchema } },
          description: "Contact created in the audience",
        },
        403: jsonErr("Plan limit reached"),
        404: jsonErr("Not found"),
        409: jsonErr("Contact already exists"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { audienceId } = c.req.valid("param");
      const body = c.req.valid("json");
      const result = await createContactOp(auth.teamId, auth.plan, {
        ...body,
        segments: [...(body.segments ?? []), { id: audienceId }],
      });
      if (!result.ok) {
        return c.json(errorBody(result.status, result.name, result.message), result.status);
      }
      return c.json({ object: "contact" as const, id: result.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/audiences/{audienceId}/contacts/{id}",
      request: { params: audienceContactParams },
      responses: {
        200: {
          content: { "application/json": { schema: getContactResponseSchema } },
          description: "Contact",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { audienceId, id } = c.req.valid("param");
      if (!(await ownsSegments(auth.teamId, [audienceId]))) {
        return c.json(errorBody(404, "not_found", "Audience not found"), 404);
      }
      const contact = await findContact(auth.teamId, id);
      if (!contact) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json(
        contactDetailWire(contact, await loadContactPropertyTypes(db, auth.teamId)),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/audiences/{audienceId}/contacts/{id}",
      request: {
        params: audienceContactParams,
        body: { content: { "application/json": { schema: updateContactRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: contactIdResponseSchema } },
          description: "Contact updated",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { audienceId, id } = c.req.valid("param");
      if (!(await ownsSegments(auth.teamId, [audienceId]))) {
        return c.json(errorBody(404, "not_found", "Audience not found"), 404);
      }
      const row = await updateContactOp(auth.teamId, id, c.req.valid("json"));
      if (row && "invalid" in row) {
        return c.json(errorBody(422, "validation_error", row.invalid), 422);
      }
      if (!row) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json({ object: "contact" as const, id: row.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/audiences/{audienceId}/contacts/{id}",
      request: { params: audienceContactParams, query: eraseQuery },
      responses: {
        200: {
          content: { "application/json": { schema: removeContactResponseSchema } },
          description: "Contact deleted",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { audienceId, id } = c.req.valid("param");
      if (!(await ownsSegments(auth.teamId, [audienceId]))) {
        return c.json(errorBody(404, "not_found", "Audience not found"), 404);
      }
      const row = await deleteContactOp(auth.teamId, id, c.req.valid("query").erase === "true");
      if (!row) return c.json(errorBody(404, "not_found", "Contact not found"), 404);
      return c.json({ object: "contact" as const, contact: row.id, deleted: true as const }, 200);
    },
  );
}

function registerTopicRoutes(app: OpenAPIHono<Env>, db: Db): void {
  const jsonErr = (description: string) => ({
    content: { "application/json": { schema: errorSchema } },
    description,
  });
  const idParam = z.object({ id: z.uuid() });
  const b = schema.topics;

  const toWire = (row: typeof schema.topics.$inferSelect) => ({
    id: row.id,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    default_subscription: wireSubscription(row.defaultSubscribed),
    visibility: row.visibility,
    created_at: row.createdAt.toISOString(),
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/topics",
      request: {
        body: { content: { "application/json": { schema: createTopicRequestSchema } } },
      },
      responses: {
        200: {
          // Full object (not just { id }): additive over the SDK's { id }
          // typing, and lets an agent confirm the create without a re-read.
          content: { "application/json": { schema: topicResponseSchema } },
          description: "Topic created",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const body = c.req.valid("json");
      const [row] = await db
        .insert(b)
        .values({
          teamId: auth.teamId,
          name: body.name,
          description: body.description ?? null,
          // Immutable after creation (topics.ts): opt_in = subscribed unless
          // the contact opts out.
          defaultSubscribed: body.default_subscription === "opt_in",
          // Omitted → the column default ('private').
          ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
        })
        .returning();
      if (!row) throw new Error("topic insert returned no row");
      return c.json(toWire(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/topics",
      responses: {
        200: {
          content: { "application/json": { schema: listTopicsResponseSchema } },
          description: "Topics",
        },
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const rows = await db
        .select()
        .from(b)
        .where(eq(b.teamId, auth.teamId))
        .orderBy(asc(b.createdAt), asc(b.id));
      // Same envelope as the other list endpoints; topics are never paginated,
      // so has_more is always false.
      return c.json(
        { object: "list" as const, data: rows.map(toWire), has_more: false as const },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/topics/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: topicResponseSchema } },
          description: "Topic",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const [row] = await db
        .select()
        .from(b)
        .where(and(eq(b.id, id), eq(b.teamId, auth.teamId)));
      if (!row) return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      return c.json(toWire(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/topics/{id}",
      request: {
        params: idParam,
        body: { content: { "application/json": { schema: updateTopicRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: topicIdResponseSchema } },
          description: "Topic updated",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const changes = {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
      };
      // The SDK always posts a body (its `id` is dropped by the schema); a
      // PATCH with nothing editable is a no-op ack, not an error.
      if (Object.keys(changes).length === 0) {
        const existing = await findTeamTopic(db, auth.teamId, id);
        if (!existing) return c.json(errorBody(404, "not_found", "Topic not found"), 404);
        return c.json({ id: existing.id }, 200);
      }
      const [row] = await db
        .update(b)
        .set(changes)
        .where(and(eq(b.id, id), eq(b.teamId, auth.teamId)))
        .returning({ id: b.id });
      if (!row) return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      return c.json({ id: row.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/topics/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: removeTopicResponseSchema } },
          description: "Topic deleted",
        },
        404: jsonErr("Not found"),
        409: jsonErr("Topic is in use"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const refusal = await deleteTopic(db, auth.teamId, id);
      if (refusal === "not_found") {
        return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      }
      if (refusal === "in_broadcast") {
        return c.json(errorBody(409, "conflict", "This topic is referenced by a broadcast"), 409);
      }
      if (refusal === "emails_waiting") {
        return c.json(errorBody(409, "conflict", "This topic has emails waiting to send"), 409);
      }
      return c.json(
        { id: id.toLowerCase(), object: "topic" as const, deleted: true as const },
        200,
      );
    },
  );
}

/**
 * Segments — MillionSend segmentation (a saved filter over the team's
 * contacts, docs/resend-compatibility.md).
 */
function registerSegmentRoutes(app: OpenAPIHono<Env>, db: Db): void {
  const jsonErr = (description: string) => ({
    content: { "application/json": { schema: errorSchema } },
    description,
  });
  const idParam = z.object({ id: z.uuid() });
  const s = schema.segments;

  const toWire = (row: typeof schema.segments.$inferSelect) => ({
    object: "segment" as const,
    id: row.id,
    name: row.name,
    filter: row.filter,
    created_at: row.createdAt.toISOString(),
  });

  // Live count of contacts the segment currently resolves to (filter matches
  // plus manual members). Reuses the one resolver, so the count can never
  // drift from what the fan-out targets.
  // The read counts the segment anyway; storing the result keeps the
  // dashboard's cached count fresh without a second scan.
  const contactCount = async (
    _teamId: string,
    segment: { id: string; teamId: string; filter: SegmentFilter | null },
  ): Promise<number> => (await recountSegment(db, segment)).count;

  const filterError = (issues: string[]) => errorBody(422, "validation_error", issues.join("; "));

  app.openapi(
    createRoute({
      method: "post",
      path: "/segments",
      request: {
        body: { content: { "application/json": { schema: createSegmentRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: segmentResponseSchema } },
          description: "Segment created",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const body = c.req.valid("json");
      // Authoritative field/operator validation (the request schema only pins
      // the wire structure): a bad filter is a 422, never stored. No filter =
      // manual segment (membership rows only).
      let filter: SegmentFilter | null = null;
      if (body.filter !== undefined) {
        const parsed = segmentFilterSchema.safeParse(body.filter);
        if (!parsed.success) {
          return c.json(filterError(parsed.error.issues.map((i) => i.message)), 422);
        }
        filter = parsed.data;
      }
      const [row] = await db
        .insert(s)
        .values({ teamId: auth.teamId, name: body.name, filter })
        .returning();
      if (!row) throw new Error("segment insert returned no row");
      return c.json(toWire(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/segments",
      description: KEYSET_LIST_DESCRIPTION,
      request: { query: listQuerySchema },
      responses: {
        200: {
          content: { "application/json": { schema: listSegmentsResponseSchema } },
          description: "Segments",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const page = await keysetPage({
        query: c.req.valid("query"),
        createdAt: s.createdAt,
        id: s.id,
        loadCursor: async (id) =>
          (
            await db
              .select({ createdAt: s.createdAt, id: s.id })
              .from(s)
              .where(and(eq(s.id, id), eq(s.teamId, auth.teamId)))
          )[0],
        loadRows: (cond, orderBy, take) =>
          db
            .select()
            .from(s)
            .where(and(eq(s.teamId, auth.teamId), cond))
            .orderBy(...orderBy)
            .limit(take),
      });
      if (page === "bad_cursor") {
        return c.json(
          errorBody(
            422,
            "validation_error",
            "invalid pagination cursor: after and before take the id of an item this list returned",
          ),
          422,
        );
      }
      return c.json(
        { object: "list" as const, data: page.rows.map(toWire), has_more: page.hasMore },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/segments/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: getSegmentResponseSchema } },
          description: "Segment",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const [row] = await db
        .select()
        .from(s)
        .where(and(eq(s.id, c.req.valid("param").id), eq(s.teamId, auth.teamId)));
      if (!row) return c.json(errorBody(404, "not_found", "Segment not found"), 404);
      return c.json({ ...toWire(row), contact_count: await contactCount(auth.teamId, row) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/segments/{id}/contacts",
      description: KEYSET_LIST_DESCRIPTION,
      request: { params: idParam, query: listContactsQuerySchema },
      responses: {
        200: {
          content: { "application/json": { schema: listContactsResponseSchema } },
          description: "Contacts the segment resolves to",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const [segment] = await db
        .select()
        .from(s)
        .where(and(eq(s.id, c.req.valid("param").id), eq(s.teamId, auth.teamId)));
      if (!segment) return c.json(errorBody(404, "not_found", "Segment not found"), 404);
      const ct = schema.contacts;
      const inSegment = segmentContactsWhere(ct, segment);
      const query = c.req.valid("query");
      const page = await keysetPage({
        query,
        createdAt: ct.createdAt,
        id: ct.id,
        loadCursor: async (id) =>
          (
            await db
              .select({ createdAt: ct.createdAt, id: ct.id })
              .from(ct)
              .where(and(eq(ct.id, id), eq(ct.teamId, auth.teamId)))
          )[0],
        loadRows: (cond, orderBy, take) =>
          db
            .select()
            .from(ct)
            .where(and(eq(ct.teamId, auth.teamId), inSegment, cond))
            .orderBy(...orderBy)
            .limit(take),
      });
      if (page === "bad_cursor") {
        return c.json(
          errorBody(
            422,
            "validation_error",
            "invalid pagination cursor: after and before take the id of an item this list returned",
          ),
          422,
        );
      }
      return c.json(
        {
          object: "list" as const,
          data: await contactItems(db, auth.teamId, page.rows, parseContactInclude(query.include)),
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/segments/{id}",
      request: {
        params: idParam,
        body: { content: { "application/json": { schema: updateSegmentRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: segmentResponseSchema } },
          description: "Segment updated",
        },
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      if (body.name === undefined && body.filter === undefined) {
        return c.json(
          errorBody(422, "validation_error", "Provide at least one of name or filter"),
          422,
        );
      }
      // undefined = keep; null = clear (the segment becomes manual-only).
      let filter: SegmentFilter | null | undefined;
      if (body.filter === null) {
        filter = null;
      } else if (body.filter !== undefined) {
        const parsed = segmentFilterSchema.safeParse(body.filter);
        if (!parsed.success) {
          return c.json(filterError(parsed.error.issues.map((i) => i.message)), 422);
        }
        filter = parsed.data;
      }
      const [row] = await db
        .update(s)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(filter !== undefined ? { filter } : {}),
        })
        .where(and(eq(s.id, id), eq(s.teamId, auth.teamId)))
        .returning();
      if (!row) return c.json(errorBody(404, "not_found", "Segment not found"), 404);
      if (filter !== undefined) await markSegmentsStale(db, { segmentId: id });
      return c.json(toWire(row), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/segments/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: removeSegmentResponseSchema } },
          description: "Segment deleted",
        },
        404: jsonErr("Not found"),
        409: jsonErr("Segment is in use"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      let row: { id: string } | undefined;
      try {
        [row] = await db
          .delete(s)
          .where(and(eq(s.id, id), eq(s.teamId, auth.teamId)))
          .returning({ id: s.id });
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          return c.json(
            errorBody(409, "conflict", "This segment is referenced by a broadcast"),
            409,
          );
        }
        throw error;
      }
      if (!row) return c.json(errorBody(404, "not_found", "Segment not found"), 404);
      return c.json({ object: "segment" as const, id: row.id, deleted: true as const }, 200);
    },
  );
}

/** Contacts the fan-out would walk, by the audience predicate it reads itself. */
async function countBroadcastAudience(
  db: Db,
  teamId: string,
  broadcast: { segmentId: string | null; topicId: string | null },
): Promise<number> {
  const where = await broadcastAudience(db, teamId, broadcast);
  if (!where) return 0;
  const [row] = await db.select({ n: count() }).from(schema.contacts).where(where);
  return row?.n ?? 0;
}

/** ISO to the second, the rounded instants the messages print. */
const isoMinute = (at: Date) =>
  roundUpToSlot(at)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
const grouped = (n: number) => n.toLocaleString("en-US");

function registerBroadcastRoutes(app: OpenAPIHono<Env>, deps: ApiDeps): void {
  const db = deps.db;
  const jsonErr = (description: string) => ({
    content: { "application/json": { schema: errorSchema } },
    description,
  });
  const idParam = z.object({ id: z.uuid() });

  const findBroadcast = async (teamId: string, id: string) =>
    (
      await db
        .select()
        .from(schema.broadcasts)
        .where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.teamId, teamId)))
    )[0];

  const findTopic = (teamId: string, id: string) => findTeamTopic(db, teamId, id);

  const findSegment = async (teamId: string, id: string) =>
    (
      await db
        .select({ id: schema.segments.id })
        .from(schema.segments)
        .where(and(eq(schema.segments.id, id), eq(schema.segments.teamId, teamId)))
    )[0];

  // Every guard plus the draft→scheduled CAS behind POST /broadcasts/{id}/send,
  // shared with send-on-create (POST /broadcasts with send: true) so the two
  // entry points can never drift.
  type SendBody = z.infer<typeof sendBroadcastResponseSchema>;
  const initiateSend = async (
    auth: ApiKeyAuth,
    broadcast: { id: string; from: string; segmentId: string | null; topicId: string | null },
    scheduledAtInput: string | undefined,
  ): Promise<
    | { ok: true; id: string; body: SendBody }
    | { ok: false; status: 400 | 403 | 422; body: ReturnType<typeof errorBody> }
  > => {
    const fail = (status: 400 | 403 | 422, name: string, message: string) => ({
      ok: false as const,
      status,
      body: errorBody(status, name, message),
    });
    // Same precondition the web router enforces: unsubscribe links are
    // built from APP_BASE_URL, and a broadcast without them must not go out.
    if (!deps.appBaseUrl) {
      return fail(
        422,
        "validation_error",
        "APP_BASE_URL is not set. Unsubscribe links are built from it. Set it, restart, send again.",
      );
    }
    const refusal = await sendRefusal(db, auth.teamId);
    if (refusal) return { ok: false as const, status: 403 as const, body: refusalBody(refusal) };
    // Same boundary as /emails: only a verified team domain may appear as
    // the sender.
    const reserved = reservedSenderRefusal(broadcast.from, deps.onboardingEmailFrom);
    if (reserved) return fail(422, reserved.name, reserved.message);
    // As batch and SMTP answer it, before a "not verified" 422 that the
    // shared row's verified status in GET /domains would contradict.
    if (isSharedInboxSender(broadcast.from, deps.sharedInboxDomain)) {
      const { name, message } = sharedSenderRefusal.body;
      return fail(403, name, message);
    }
    const domain = await verifySenderDomain(db, auth.teamId, broadcast.from);
    if (!domain.ok) {
      return fail(
        422,
        "validation_error",
        domain.reason === "invalid_sender"
          ? 'from must be a single address like ada@example.com or "Ada Lovelace" <ada@example.com>; quote a display name that contains a comma'
          : `The ${domain.fromDomain} domain is not verified for this team`,
      );
    }
    // Same per-key domain confinement as /emails and SMTP: a domain-scoped
    // key must not send from a different team domain.
    if (keyForbidsSendingDomain(auth, domain.domainId)) {
      return fail(403, "restricted_api_key", RESTRICTED_DOMAIN_MESSAGE);
    }
    // Platform breaker or the operator's hold on this SES region, when it
    // holds this team's broadcasts: they wait; /emails is deliberately not
    // gated by it. The caller is never told why: the platform's rates are
    // not the customer's to see.
    if (await regionPause(db, domain.region, auth.teamId)) {
      return fail(
        403,
        "broadcasts_paused",
        "Broadcasts can't be sent right now. Sending resumes automatically; try again later. Transactional email is unaffected.",
      );
    }
    // The operator's pause is the team's own hold, transactional mail aside.
    const standing = await fetchTeamStanding(db, auth.teamId);
    if (standing?.broadcastsPausedByOperatorAt) {
      return fail(
        403,
        "broadcasts_paused",
        "Broadcast sending is paused for this team by the instance operator. Transactional email is unaffected.",
      );
    }
    // Schema-validated, so parseScheduledAt always resolves (the ?? only
    // satisfies the type); relative forms ("in 2 days") resolve against now.
    const scheduledAt =
      (scheduledAtInput ? parseScheduledAt(scheduledAtInput) : null) ?? new Date();
    // A domain warming up its reputation sends by the warm-up's day, not by
    // the region's room, so its own plan says when the send finishes.
    const ramp = await getWarmup(db, auth.teamId, domain.domainId);
    const warmup =
      ramp?.status === "warming" || ramp?.status === "paused"
        ? await warmupSendPreview(db, {
            teamId: auth.teamId,
            domainId: domain.domainId,
            segmentId: broadcast.segmentId,
            topicId: broadcast.topicId,
            at: scheduledAt,
          })
        : null;
    // The warm-up's own plan meets the same horizon a paced send does; a
    // paused warm-up has no finish, and its send waits.
    if (warmup?.plan) {
      const horizonDays = deps.pacing
        ? await deps.pacing.horizonDays()
        : pacingHorizonDays(PACING_HORIZON_MAX_RETENTION_DAYS);
      if (warmupPastHorizon(warmup.plan, horizonDays)) {
        return fail(
          422,
          "broadcast_too_large",
          `At this warm-up's pace this broadcast needs more than ${horizonDays} days. Raise the daily target or send to a smaller segment.`,
        );
      }
    }
    // The planner says when the send finishes and refuses one that would
    // not finish inside the horizon; without SES's numbers it says nothing.
    const estimate = warmup?.plan
      ? null
      : await estimateSend(auth.teamId, broadcast, domain, scheduledAt);
    if (estimate?.blocked) {
      return fail(
        422,
        "broadcast_too_large",
        `This audience of ${grouped(estimate.count)} needs more than ${estimate.horizonDays} days of sending capacity. Split it into smaller segments or ${deps.isCloud ? "contact support" : "ask your instance operator for more capacity"}.`,
      );
    }
    const [row] = await db
      .update(schema.broadcasts)
      .set({ status: "scheduled", scheduledAt, updatedAt: new Date() })
      .where(and(eq(schema.broadcasts.id, broadcast.id), eq(schema.broadcasts.status, "draft")))
      .returning({ id: schema.broadcasts.id });
    if (!row) {
      return fail(400, "invalid_parameter", "Only draft broadcasts can be sent");
    }
    // Enqueue failure must not undo the commit — the reconcile sweep
    // re-enqueues scheduled broadcasts whose job was lost.
    try {
      await deps.enqueueBroadcastSend?.(row.id, { startAfter: scheduledAt });
    } catch (err) {
      console.error("broadcast.send enqueue failed; reconcile sweep will recover", err);
    }
    const body: SendBody = {
      id: row.id,
      finishes_at: (warmup?.plan ?? estimate)?.finishesAt?.toISOString() ?? null,
      estimated: true,
    };
    if (warmup?.status === "paused") {
      body.warning = {
        code: "warming_up",
        days: 0,
        message: "This domain's warm-up is paused, so this broadcast waits until it resumes.",
      };
    } else if (warmup?.plan?.finishesAt) {
      const { days } = warmup.plan;
      body.warning = {
        code: "warming_up",
        days,
        message: `This domain is warming up, so this broadcast goes out over about ${days === 1 ? "1 day" : `${days} days`}, most active contacts first.`,
      };
    } else if (estimate?.newDomainHold && estimate.limit) {
      const { days, limit } = estimate;
      const cap = grouped(limit.cap);
      body.warning = {
        code: "new_domain_limit",
        days,
        message: estimate.finishesAt
          ? `${limit.name} sends up to ${cap} emails a day for now, so this broadcast goes out over about ${days === 1 ? "1 day" : `${days} days`}.`
          : `${limit.name} sends up to ${cap} emails a day for now, so this broadcast goes out over more than ${days} days. Steady clean sending lifts the limit sooner.`,
      };
    } else if (
      estimate?.finishesAt &&
      estimate.startsAt &&
      estimate.first === 0 &&
      !estimate.planHold
    ) {
      body.warning = {
        code: "queued_behind",
        days: estimate.days,
        message: `Other sends are ahead; this one starts about ${isoMinute(estimate.startsAt)} and finishes about ${isoMinute(estimate.finishesAt)}.`,
      };
    } else if (estimate?.finishesAt && estimate.first < estimate.count) {
      body.warning = {
        code: "paced",
        days: estimate.days,
        message: `${grouped(estimate.count)} recipients exceed the broadcast capacity available now; sending is paced and finishes about ${isoMinute(estimate.finishesAt)}. Transactional email is unaffected.`,
      };
    }
    return { ok: true, id: row.id, body };
  };

  /**
   * The new send planned beside the region's broadcasts in flight, at its
   * scheduled instant (the window and the caps are aged to it), under its
   * sender domain's new domain limit too. Null when the planner has no SES
   * numbers to work from.
   */
  const estimateSend = async (
    teamId: string,
    broadcast: { id: string; segmentId: string | null; topicId: string | null },
    sender: { region: string; domainId: string },
    at: Date,
  ) => {
    if (!deps.pacing) return null;
    const account = await deps.pacing.regionAccount(sender.region);
    if (!account) return null;
    const [count, quota, health, reservePercent, rateCeiling, horizonDays, limits] =
      await Promise.all([
        countBroadcastAudience(db, teamId, broadcast),
        fetchTeamQuota(db, teamId, deps.isCloud),
        fetchDeliverabilityHealth(db, teamId),
        deps.pacing.reservePercent(),
        deps.pacing.rateCeiling(),
        deps.pacing.horizonDays(),
        newDomainLimitStatus(db, { teamId, domainIds: [sender.domainId] }),
      ]);
    const limit = limits[0] ?? null;
    const caps = quota ? planCaps(quota, await quotaUsage(db, teamId, quota), new Date()) : [];
    const plan = await planRegionSend(db, {
      region: sender.region,
      account,
      reservePercent,
      rateCeiling,
      horizonDays,
      newSend: {
        key: broadcast.id,
        count,
        at,
        spacingMs: broadcastSendSpacingMs(health.status),
        caps: limit ? [...caps, newDomainLimitPlanCap(limit)] : caps,
      },
    });
    const mine = plan.estimates.find((e) => e.key === broadcast.id);
    return mine ? { ...mine, count, horizonDays, limit } : null;
  };

  /**
   * finishes_at per broadcast of the team still going out: a warming
   * domain's from its warm-up's plan, the rest from one planner run per
   * region, under the team's own caps.
   */
  const liveFinishes = async (teamId: string): Promise<Map<string, Date | null>> => {
    const out = new Map<string, Date | null>();
    const mine = await sendingBroadcasts(db, { teamId });
    for (const [id, plan] of await warmupBroadcastPlans(db, mine)) out.set(id, plan.finishesAt);
    if (!deps.pacing) return out;
    const regions = new Set(mine.flatMap((b) => (b.region && !b.warmup ? [b.region] : [])));
    if (regions.size === 0) return out;
    const [reservePercent, rateCeiling, horizonDays, quota] = await Promise.all([
      deps.pacing.reservePercent(),
      deps.pacing.rateCeiling(),
      deps.pacing.horizonDays(),
      fetchTeamQuota(db, teamId, deps.isCloud),
    ]);
    const caps = quota ? planCaps(quota, await quotaUsage(db, teamId, quota), new Date()) : [];
    const limits = await newDomainLimitStatus(db, {
      teamId,
      domainIds: mine.flatMap((b) => (b.domainId && !b.warmup ? [b.domainId] : [])),
    });
    const limitCaps = (domainId: string | null) => {
      const limit = limits.find((l) => l.domainId === domainId);
      return limit ? [newDomainLimitPlanCap(limit)] : [];
    };
    for (const region of regions) {
      const account = await deps.pacing.regionAccount(region);
      if (!account) continue;
      const plan = await planRegionSend(db, {
        region,
        account,
        reservePercent,
        rateCeiling,
        horizonDays,
        capsFor: (b) =>
          b.teamId === teamId
            ? [...caps.map((c) => ({ ...c })), ...limitCaps(b.domainId)]
            : undefined,
      });
      for (const e of plan.estimates) out.set(e.key, e.finishesAt);
    }
    return out;
  };

  /**
   * Rows handed to SES so far, per broadcast, in one grouped count; null
   * before the fan-out wrote any row and once the rows have left the
   * metadata retention window.
   */
  const sentCounts = async (
    broadcasts: readonly { id: string; status: string }[],
  ): Promise<Map<string, number | null>> => {
    const out = new Map<string, number | null>(broadcasts.map((b) => [b.id, null]));
    const ids = broadcasts
      .filter((b) => b.status !== "draft" && b.status !== "scheduled")
      .map((b) => b.id);
    if (ids.length === 0) return out;
    const e = schema.emails;
    const rows = await db
      .select({
        id: e.broadcastId,
        sent: sql<number>`count(*) filter (where ${e.sentAt} is not null)::int`,
      })
      .from(e)
      .where(inArray(e.broadcastId, ids))
      .groupBy(e.broadcastId);
    for (const row of rows) if (row.id) out.set(row.id, row.sent);
    return out;
  };

  const parseReplyTo = (stored: string | null): string[] | null =>
    stored === null ? null : (JSON.parse(stored) as string[]);

  app.openapi(
    createRoute({
      method: "post",
      path: "/broadcasts",
      request: {
        body: { content: { "application/json": { schema: createBroadcastRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: sendBroadcastResponseSchema } },
          description: "Broadcast created (and scheduled when send: true)",
        },
        400: jsonErr("Broadcast state conflict"),
        403: jsonErr("Restricted API key, sending paused, or a From on the shared inbox domain"),
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const body = c.req.valid("json");
      // Targeting is optional: no segment and no topic means every contact.
      if (body.segment_id !== undefined && !(await findSegment(auth.teamId, body.segment_id))) {
        return c.json(errorBody(422, "validation_error", "Segment not found"), 422);
      }
      if (body.topic_id != null && !(await findTopic(auth.teamId, body.topic_id))) {
        return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      }
      // A domain-scoped key must not even stage a broadcast from a domain
      // outside its scope. Sender-domain verification stays deferred to send
      // (a draft may hold an as-yet-unverified From), so only a resolved
      // verified domain is scope-checked here.
      const domain = await verifySenderDomain(db, auth.teamId, body.from);
      if (domain.ok && keyForbidsSendingDomain(auth, domain.domainId)) {
        return c.json(errorBody(403, "restricted_api_key", RESTRICTED_DOMAIN_MESSAGE), 403);
      }
      const [row] = await db
        .insert(schema.broadcasts)
        .values({
          teamId: auth.teamId,
          segmentId: body.segment_id ?? null,
          topicId: body.topic_id ?? null,
          name: body.name ?? null,
          from: body.from,
          subject: body.subject,
          replyTo: body.reply_to ? JSON.stringify(body.reply_to) : null,
          previewText: body.preview_text ?? null,
          html: body.html ?? null,
          text: body.text ?? null,
        })
        .returning({ id: schema.broadcasts.id });
      if (!row) throw new Error("broadcast insert returned no row");
      // send: true — the identical guards and scheduling as POST
      // /broadcasts/{id}/send. A failed guard returns its error but the
      // just-created draft remains, fixable and sendable later.
      if (body.send) {
        const out = await initiateSend(
          auth,
          {
            id: row.id,
            from: body.from,
            segmentId: body.segment_id ?? null,
            topicId: body.topic_id ?? null,
          },
          body.scheduled_at,
        );
        if (!out.ok) return c.json(out.body, out.status);
        return c.json(out.body, 200);
      }
      return c.json({ id: row.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/broadcasts",
      description: KEYSET_LIST_DESCRIPTION,
      request: { query: listQuerySchema },
      responses: {
        200: {
          content: { "application/json": { schema: listBroadcastsResponseSchema } },
          description: "Broadcasts",
        },
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const b = schema.broadcasts;
      const page = await keysetPage({
        query: c.req.valid("query"),
        createdAt: b.createdAt,
        id: b.id,
        loadCursor: async (id) =>
          (
            await db
              .select({ createdAt: b.createdAt, id: b.id })
              .from(b)
              .where(and(eq(b.id, id), eq(b.teamId, auth.teamId)))
          )[0],
        loadRows: (cond, orderBy, take) =>
          db
            .select()
            .from(b)
            .where(and(eq(b.teamId, auth.teamId), cond))
            .orderBy(...orderBy)
            .limit(take),
      });
      if (page === "bad_cursor") {
        return c.json(
          errorBody(
            422,
            "validation_error",
            "invalid pagination cursor: after and before take the id of an item this list returned",
          ),
          422,
        );
      }
      const [finishes, sent] = await Promise.all([
        page.rows.some((r) => r.status === "sending")
          ? liveFinishes(auth.teamId)
          : Promise.resolve(new Map<string, Date | null>()),
        sentCounts(page.rows),
      ]);
      return c.json(
        {
          object: "list" as const,
          data: page.rows.map((r) => ({
            id: r.id,
            name: r.name,
            segment_id: r.segmentId,
            status: wireBroadcastStatus(r.status),
            created_at: r.createdAt.toISOString(),
            scheduled_at: r.scheduledAt?.toISOString() ?? null,
            sent_at: r.sentAt?.toISOString() ?? null,
            sent_count: sent.get(r.id) ?? null,
            finishes_at:
              r.status === "sending" ? (finishes.get(r.id)?.toISOString() ?? null) : null,
          })),
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/broadcasts/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: getBroadcastResponseSchema } },
          description: "Broadcast",
        },
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const broadcast = await findBroadcast(auth.teamId, c.req.valid("param").id);
      if (!broadcast) return c.json(errorBody(404, "not_found", "Broadcast not found"), 404);
      return c.json(
        {
          object: "broadcast" as const,
          id: broadcast.id,
          name: broadcast.name,
          segment_id: broadcast.segmentId,
          from: broadcast.from,
          subject: broadcast.subject,
          reply_to: parseReplyTo(broadcast.replyTo),
          preview_text: broadcast.previewText,
          topic_id: broadcast.topicId,
          html: broadcast.html,
          text: broadcast.text,
          status: wireBroadcastStatus(broadcast.status),
          created_at: broadcast.createdAt.toISOString(),
          scheduled_at: broadcast.scheduledAt?.toISOString() ?? null,
          sent_at: broadcast.sentAt?.toISOString() ?? null,
          sent_count: (await sentCounts([broadcast])).get(broadcast.id) ?? null,
          finishes_at:
            broadcast.status === "sending"
              ? ((await liveFinishes(auth.teamId)).get(broadcast.id)?.toISOString() ?? null)
              : null,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/broadcasts/{id}",
      request: {
        params: idParam,
        body: { content: { "application/json": { schema: updateBroadcastRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: broadcastIdResponseSchema } },
          description: "Broadcast updated",
        },
        400: jsonErr("Not a draft"),
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const broadcast = await findBroadcast(auth.teamId, id);
      if (!broadcast) return c.json(errorBody(404, "not_found", "Broadcast not found"), 404);
      if (broadcast.status !== "draft") {
        return c.json(
          errorBody(400, "invalid_parameter", "Only draft broadcasts can be updated"),
          400,
        );
      }
      if (body.segment_id !== undefined && !(await findSegment(auth.teamId, body.segment_id))) {
        return c.json(errorBody(422, "validation_error", "Segment not found"), 422);
      }
      if (body.topic_id != null && !(await findTopic(auth.teamId, body.topic_id))) {
        return c.json(errorBody(404, "not_found", "Topic not found"), 404);
      }
      const [row] = await db
        .update(schema.broadcasts)
        .set({
          updatedAt: new Date(),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.segment_id !== undefined ? { segmentId: body.segment_id } : {}),
          ...(body.topic_id !== undefined ? { topicId: body.topic_id } : {}),
          ...(body.from !== undefined ? { from: body.from } : {}),
          ...(body.subject !== undefined ? { subject: body.subject } : {}),
          ...(body.html !== undefined ? { html: body.html } : {}),
          ...(body.text !== undefined ? { text: body.text } : {}),
          ...(body.reply_to !== undefined ? { replyTo: JSON.stringify(body.reply_to) } : {}),
          ...(body.preview_text !== undefined ? { previewText: body.preview_text } : {}),
        })
        // Status re-checked in the WHERE: a send racing this update must not
        // let a draft-only edit land on a scheduled/sending broadcast.
        .where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.status, "draft")))
        .returning({ id: schema.broadcasts.id });
      if (!row) {
        return c.json(
          errorBody(400, "invalid_parameter", "Only draft broadcasts can be updated"),
          400,
        );
      }
      return c.json({ id: row.id }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/broadcasts/{id}",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: removeBroadcastResponseSchema } },
          description: "Broadcast deleted",
        },
        400: jsonErr("Not a draft"),
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const broadcast = await findBroadcast(auth.teamId, id);
      if (!broadcast) return c.json(errorBody(404, "not_found", "Broadcast not found"), 404);
      if (broadcast.status !== "draft") {
        return c.json(
          errorBody(400, "invalid_parameter", "Only draft broadcasts can be deleted"),
          400,
        );
      }
      const [row] = await db
        .delete(schema.broadcasts)
        .where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.status, "draft")))
        .returning({ id: schema.broadcasts.id });
      if (!row) {
        return c.json(
          errorBody(400, "invalid_parameter", "Only draft broadcasts can be deleted"),
          400,
        );
      }
      return c.json({ object: "broadcast" as const, id: row.id, deleted: true as const }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/broadcasts/{id}/send",
      request: {
        params: idParam,
        body: { content: { "application/json": { schema: sendBroadcastRequestSchema } } },
      },
      responses: {
        200: {
          content: { "application/json": { schema: sendBroadcastResponseSchema } },
          description: "Broadcast scheduled; finishes_at and warning say when it goes out",
        },
        400: jsonErr("Not a draft"),
        403: jsonErr("Sending paused, or a From on the shared inbox domain"),
        404: jsonErr("Not found"),
        422: jsonErr("Validation error"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const broadcast = await findBroadcast(auth.teamId, id);
      if (!broadcast) return c.json(errorBody(404, "not_found", "Broadcast not found"), 404);
      if (broadcast.status !== "draft") {
        return c.json(
          errorBody(400, "invalid_parameter", "Only draft broadcasts can be sent"),
          400,
        );
      }
      const out = await initiateSend(auth, broadcast, body.scheduled_at);
      if (!out.ok) return c.json(out.body, out.status);
      return c.json(out.body, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/broadcasts/{id}/cancel",
      request: { params: idParam },
      responses: {
        200: {
          content: { "application/json": { schema: cancelBroadcastResponseSchema } },
          description: "Broadcast canceled",
        },
        400: jsonErr("Not queued"),
        404: jsonErr("Not found"),
      },
    }),
    async (c) => {
      const auth = c.get("auth");
      const { id } = c.req.valid("param");
      const broadcast = await findBroadcast(auth.teamId, id);
      if (!broadcast) return c.json(errorBody(404, "not_found", "Broadcast not found"), 404);
      // Scheduled or sending: the fan-out's heartbeat re-checks status, so a
      // cancel that wins this update stops a racing walk at its next page;
      // whatever it already wrote is stopped below, and a row a racing page
      // commits afterwards is refused at send time.
      const [row] = await db
        .update(schema.broadcasts)
        .set({ status: "canceled", updatedAt: new Date() })
        .where(
          and(
            eq(schema.broadcasts.id, id),
            inArray(schema.broadcasts.status, ["scheduled", "sending"]),
          ),
        )
        .returning({
          id: schema.broadcasts.id,
          // Contacts a walk cut short never reached are stopped too.
          unwritten: sql<number>`case when ${schema.broadcasts.recipientCount} is null then greatest(0, coalesce(${schema.broadcasts.audienceCount}, 0) - (select count(*)::int from ${schema.emails} where ${schema.emails.broadcastId} = ${schema.broadcasts.id})) else 0 end`,
        });
      if (!row) {
        return c.json(
          errorBody(400, "invalid_parameter", "Only queued broadcasts can be canceled"),
          400,
        );
      }
      const canceledRemaining =
        (await cancelBroadcastRows(db, { broadcastId: row.id, teamId: auth.teamId })) +
        row.unwritten;
      return c.json(
        { object: "broadcast" as const, id: row.id, canceled_remaining: canceledRemaining },
        200,
      );
    },
  );
}

export function createApi(deps: ApiDeps): OpenAPIHono<Env> {
  const app = new OpenAPIHono<Env>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(errorBody(422, "validation_error", validationMessage(result.error)), 422);
      }
    },
  });

  // First middleware: MCP tools authenticate their in-process REST calls by
  // Request identity (see INTERNAL_AUTH). Must run before any middleware that
  // could replace c.req.raw, and before the request logger reads `auth`.
  app.use("*", async (c, next) => {
    const internal = INTERNAL_AUTH.get(c.req.raw);
    if (internal) c.set("auth", internal);
    return next();
  });

  // Uncaught throws and unmatched routes must still speak Resend's error
  // format — SDK clients parse the body as JSON. The 404 never echoes the
  // path: it can carry an address, and the request log keeps response bodies.
  app.notFound((c) =>
    c.json(errorBody(404, "not_found", "The requested endpoint does not exist."), 404),
  );
  app.onError((err, c) => {
    // The request validators refuse a malformed JSON body (400) or one that
    // isn't JSON (415) by throwing: the caller's mistake, not ours to report.
    if (err instanceof HTTPException && err.status < 500) {
      return c.json(errorBody(err.status, "invalid_parameter", err.message), err.status);
    }
    // A value the database cannot store, from the body, path or query, is
    // the caller's mistake too. Not on /ses/events or /cloudflare/events:
    // that data is the provider's, and a 500 is reported here and retried
    // by SNS or the events Worker.
    const unstorable = isProviderEventPath(c.req.path) ? null : unstorableValueMessage(err);
    if (unstorable) return c.json(errorBody(422, "validation_error", unstorable), 422);
    console.error("unhandled api error", err);
    void captureError(err, { teamId: c.get("auth")?.teamId, tags: { route: routePath(c, -1) } });
    return c.json(errorBody(500, "internal_server_error", "An unexpected error occurred"), 500);
  });

  // Wildcard CORS is safe here: auth is an explicit Authorization header
  // (never cookies), so cross-origin pages can't ride ambient credentials.
  // It's what lets the docs playground call the API from the browser.
  // allowHeaders unset -> hono reflects Access-Control-Request-Headers.
  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      exposeHeaders: ["retry-after"],
      maxAge: 86400,
    }),
  );
  // The MX's deliveries carry more than this: their route applies its own
  // limit once the caller is authenticated, so an anonymous request never gets
  // the larger allowance buffered.
  const defaultBodyLimit = bodyLimit({
    maxSize: DEFAULT_BODY_LIMIT_BYTES,
    onError: bodyTooLarge(DEFAULT_BODY_LIMIT_BYTES),
  });
  app.use("*", (c, next) =>
    c.req.method === "POST" && deps.receiving && c.req.path === MX_DELIVER_URL_PATH
      ? next()
      : defaultBodyLimit(c, next),
  );
  app.use("*", secureHeaders());

  const health = { status: "ok" as const, revision: deps.revision ?? "unknown" };
  app.get("/health", (c) => c.json(health));

  app.doc("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "MillionSend API", version: "1.0.0" },
    // Servers drive the docs playground's target picker: Cloud first (docs
    // convention), then a variable entry self-hosters point at their origin.
    servers: [
      { url: "https://api.millionsend.com", description: "MillionSend Cloud" },
      {
        url: "{baseUrl}",
        description: "Self-hosted instance",
        variables: { baseUrl: { default: "http://localhost:3001" } },
      },
    ],
  });

  // After-response request logging, authenticated requests only — an
  // unauthenticated 401 has no team to attribute the row to. /ses/events is
  // excluded entirely (SNS traffic, not a customer API call). Fire-and-forget:
  // a logging failure must never fail or slow the response. Headers are never
  // stored (Authorization included); see request-log.ts for what is.
  app.use("*", async (c, next) => {
    const startedAt = Date.now();
    await next();
    const auth = c.get("auth");
    if (!auth || isProviderEventPath(c.req.path)) return;
    const durationMs = Date.now() - startedAt;
    const { method } = c.req;
    const path = maskEmailPathSegments(c.req.path);
    const statusCode = c.res.status;
    const requestLength = c.req.header("content-length");
    const responseLength = c.res.headers.get("content-length");
    const responseType = c.res.headers.get("content-type");
    // Cloned before the response is returned; both body reads happen off the
    // request's critical path (the request body comes from Hono's parse cache).
    const resClone = c.res.clone();
    void (async () => {
      await deps.db.insert(schema.apiRequests).values({
        teamId: auth.teamId,
        apiKeyId: auth.apiKeyId,
        oauthClientId: auth.oauthClientId ?? null,
        method,
        path,
        statusCode,
        durationMs,
        requestBytes: requestLength == null ? null : Number(requestLength),
        responseBytes: responseLength == null ? null : Number(responseLength),
        requestBody: await loggedBody(path, c.req.header("content-type"), requestLength, () =>
          c.req.text(),
        ),
        responseBody: await loggedBody(path, responseType, responseLength, () => resClone.text()),
      });
    })().catch((err: unknown) => {
      // A failed insert's message quotes the row, request and response bodies
      // included, so only its class and SQLSTATE reach the process log.
      console.error("api request log failed", ...errorClassAndCode(err));
    });
  });

  // Failed authentications are counted per client IP: every attempt costs a
  // prefix-indexed key lookup, and nothing else throttles a caller that has
  // no key to bucket on.
  const countAuthFailure = fixedWindowCounter();
  const authFailure = (c: Context, name: string, message: string, status: 401 | 403 = 401) => {
    const ip = clientIp(c, deps.isCloud);
    if (ip) {
      const failures = countAuthFailure(`ip:${ip}`);
      if (failures.count > AUTH_FAILURES_PER_MINUTE) {
        c.header("retry-after", String(failures.retryAfterSec));
        return c.json(
          errorBody(429, "rate_limit_exceeded", "Too many failed authentication attempts"),
          429,
        );
      }
    }
    return c.json(errorBody(status, name, message), status);
  };

  const requireApiKey = createMiddleware<Env>(async (c, next) => {
    // Both /emails and /emails/* register this; skip the second pass.
    if (c.get("auth")) return next();
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    const prefix = token ? extractTokenPrefix(token) : null;
    if (!token || !prefix) {
      return authFailure(c, "missing_api_key", "Missing or malformed API key");
    }
    const auth = await authenticateApiKey(deps.db, token);
    if (!auth) {
      return authFailure(c, "invalid_api_key", "API key is invalid");
    }
    c.set("auth", auth);
    // SECURITY: an inbox-scoped key reaches only the allow-listed routes of its
    // own inbox; every other route, and any route added later, is refused.
    if (auth.inboxId && !inboxKeyAllows(c.req.method, c.req.path, auth.inboxId)) {
      return c.json(errorBody(403, "restricted_api_key", INBOX_KEY_SCOPE_MESSAGE), 403);
    }
    await next();
  });

  // SECURITY: a "sending_access" key is confined to the send surface
  // (/emails*). Every management group mounts this after requireApiKey, so a
  // sending key hitting contacts/segments/broadcasts/topics is 403, not a
  // silent success. "full_access" keys pass through.
  const requireFullAccess = createMiddleware<Env>(async (c, next) => {
    if (c.get("auth")?.permission === "sending_access") {
      return c.json(errorBody(403, "restricted_api_key", "This API key can only send emails"), 403);
    }
    return next();
  });

  // SECURITY: the dashboard's adminProcedure line. Only an MCP call carries a
  // role (ApiKeyAuth.role), so a member's agent is refused here whichever
  // tool reached the route.
  const requireAdmin = createMiddleware<Env>(async (c, next) => {
    const role = c.get("auth")?.role;
    if (role && !isAdminRole(role)) {
      return c.json(
        errorBody(403, "forbidden", "This action requires the owner or admin role"),
        403,
      );
    }
    return next();
  });
  // Every write to sending domains, webhooks and API keys; in the audience,
  // lifting suppressions, bulk deletes and erasure (a plain delete is not).
  app.on(
    ["POST", "PATCH", "DELETE"],
    ["/domains", "/domains/*", "/webhooks", "/webhooks/*", "/api-keys", "/api-keys/*"],
    requireAdmin,
  );
  app.on("POST", ["/suppressions/batch/remove", "/contacts/batch/remove"], requireAdmin);
  // Inbox exposure: deleting an inbox, its safety rules, erasing received mail.
  app.on("DELETE", ["/inboxes/:id", "/emails/receiving/:id"], requireAdmin);
  app.on("PATCH", "/inboxes/:id/safety", requireAdmin);
  app.on("DELETE", "/suppressions/:id", requireAdmin);
  app.on("DELETE", ["/contacts/:id", "/audiences/:audienceId/contacts/:id"], (c, next) =>
    c.req.query("erase") === "true" ? requireAdmin(c, next) : next(),
  );

  const countTeamRequest = fixedWindowCounter();
  const enforceRateLimit = createMiddleware<Env>(async (c, next) => {
    // Exact + wildcard middleware registrations can both match one request.
    if (c.get("rateLimited")) return next();
    c.set("rateLimited", true);
    const auth = c.get("auth");
    // OAuth (MCP) callers have no api_keys row to bucket on; the /mcp gate
    // rate-limits them per user instead.
    if (!auth || auth.apiKeyId === null) return next();
    const key = await countApiKeyRequest(deps.db, auth.apiKeyId);
    if (key.count > (deps.rateLimitPerMinute ?? API_RATE_LIMIT_PER_MINUTE_DEFAULT)) {
      c.header("retry-after", String(key.retryAfterSec));
      return c.json(errorBody(429, "rate_limit_exceeded", "Too many requests"), 429);
    }
    // The team bucket spans every key, so minting keys cannot multiply the cap.
    const team = countTeamRequest(`team:${auth.teamId}`);
    if (team.count > (deps.teamRateLimitPerMinute ?? TEAM_RATE_LIMIT_PER_MINUTE_DEFAULT)) {
      c.header("retry-after", String(team.retryAfterSec));
      return c.json(errorBody(429, "rate_limit_exceeded", "Too many requests"), 429);
    }
    return next();
  });

  app.use("/emails", requireApiKey, enforceRateLimit);
  app.use("/emails/*", requireApiKey, enforceRateLimit);

  app.use("/contacts", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/contacts/*", requireApiKey, enforceRateLimit, requireFullAccess);
  // Legacy audiences aliases (contacts nested under /audiences/{id}) are
  // registered by registerContactRootRoutes and share the contacts policy.
  app.use("/audiences/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerContactRootRoutes(app, deps);

  app.use("/contact-properties", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/contact-properties/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerContactPropertyRoutes(app, deps.db);

  app.use("/segments", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/segments/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerSegmentRoutes(app, deps.db);

  app.use("/broadcasts", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/broadcasts/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerBroadcastRoutes(app, deps);

  app.use("/topics", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/topics/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerTopicRoutes(app, deps.db);

  app.use("/domains", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/domains/*", requireApiKey, enforceRateLimit, requireFullAccess);
  if (deps.ses) registerDomainRoutes(app, deps, deps.ses);

  app.use("/api-keys", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/api-keys/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerApiKeyRoutes(app, deps.db);

  app.use("/webhooks", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/webhooks/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerWebhookRoutes(app, deps.db, deps.keyring);

  app.use("/suppressions", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/suppressions/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerSuppressionRoutes(app, deps.db, {
    enqueue: deps.enqueueWebhookDeliveries,
    unsuppressSes: deps.enqueueSesUnsuppress,
  });

  app.use("/templates", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/templates/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerTemplateRoutes(app, deps.db);

  app.use("/deliverability", requireApiKey, enforceRateLimit, requireFullAccess);

  app.use("/usage", requireApiKey, enforceRateLimit, requireFullAccess);
  registerUsageRoutes(app, deps);

  app.use("/inboxes", requireApiKey, enforceRateLimit, requireFullAccess);
  app.use("/inboxes/*", requireApiKey, enforceRateLimit, requireFullAccess);
  registerInboxRoutes(app, deps, { requireFullAccess });
  registerInboxSendRoutes(app, deps, { requireFullAccess });

  const sendRoute = createRoute({
    method: "post",
    path: "/emails",
    request: {
      body: { content: { "application/json": { schema: sendEmailRequestSchema } } },
    },
    responses: {
      200: {
        content: { "application/json": { schema: sendEmailResponseSchema } },
        description: "Email accepted",
      },
      403: {
        content: { "application/json": { schema: errorSchema } },
        description: "Restricted API key",
      },
      404: {
        content: { "application/json": { schema: errorSchema } },
        description: "Not found",
      },
      409: {
        content: { "application/json": { schema: errorSchema } },
        description: "Idempotency conflict",
      },
      422: {
        content: { "application/json": { schema: errorSchema } },
        description: "Validation error",
      },
      429: {
        content: { "application/json": { schema: errorSchema } },
        description: "Sending quota exceeded",
      },
    },
  });

  const sendAnswer = async (teamId: string, id: string) =>
    (await sendAnswers(deps.db, teamId, [id]))[0] ?? { id };

  app.openapi(sendRoute, async (c) => {
    const auth = c.get("auth");
    const body = c.req.valid("json");

    // Same boundary as broadcasts: a topic reference outside the caller's
    // team must not leak into the send.
    if (body.topic_id != null && !(await findTeamTopic(deps.db, auth.teamId, body.topic_id))) {
      return c.json(errorBody(404, "not_found", "Topic not found"), 404);
    }

    const reserved = reservedSenderRefusal(body.from, deps.onboardingEmailFrom);
    if (reserved) return c.json(errorBody(422, reserved.name, reserved.message), 422);
    let domainId: string | null = null;
    if (isSharedInboxSender(body.from, deps.sharedInboxDomain)) {
      const refusal = await sharedFromRefusal(deps, auth);
      if (refusal) return c.json(refusal.body, refusal.status);
    } else {
      const domain = await verifySenderDomain(deps.db, auth.teamId, body.from);
      if (!domain.ok) {
        return c.json(
          errorBody(
            422,
            "validation_error",
            domain.reason === "invalid_sender"
              ? 'from must be a single address like ada@example.com or "Ada Lovelace" <ada@example.com>; quote a display name that contains a comma'
              : `The ${domain.fromDomain} domain is not verified for this team`,
          ),
          422,
        );
      }
      if (keyForbidsSendingDomain(auth, domain.domainId)) {
        return c.json(errorBody(403, "restricted_api_key", RESTRICTED_DOMAIN_MESSAGE), 403);
      }
      domainId = domain.domainId;
    }

    // Idempotency FIRST: a replay must return the stored response even if
    // recipients were suppressed after the original send.
    const idemKey = c.req.header("idempotency-key") ?? null;
    if (idemKey) {
      const begin = await beginIdempotent(deps.db, {
        teamId: auth.teamId,
        key: idemKey,
        bodyHash: canonicalBodyHash(body),
      });
      if (begin.kind === "replay") {
        const first = begin.emailIds[0];
        if (first) return c.json(await sendAnswer(auth.teamId, first), 200);
        return c.json(
          errorBody(409, "concurrent_idempotent_requests", "Idempotency record is incomplete"),
          409,
        );
      }
      if (begin.kind === "conflict") {
        return c.json(
          errorBody(
            409,
            "invalid_idempotent_request",
            "Idempotency key was used with a different payload",
          ),
          409,
        );
      }
      if (begin.kind === "in_flight") {
        return c.json(
          errorBody(
            409,
            "concurrent_idempotent_requests",
            "A request with this idempotency key is still processing",
          ),
          409,
        );
      }
    }

    try {
      const result = await acceptEmail(deps, auth, toAcceptPayload(body, domainId), {
        parkUnderReview: true,
        recordSuppressed: true,
        completeInTx: idemKey
          ? async (tx, emailId) => {
              const recorded = await completeIdempotent(tx, {
                teamId: auth.teamId,
                key: idemKey,
                emailIds: [emailId],
              });
              // Another owner took over and recorded its own response:
              // abort so this branch produces no second email.
              if (!recorded) throw new IdempotencyTakeoverError();
            }
          : undefined,
      });
      if (!result.ok) {
        if (idemKey) await releaseIdempotent(deps.db, { teamId: auth.teamId, key: idemKey });
        const rejection = acceptRejection(result);
        if (rejection.retryAfterSec) c.header("retry-after", String(rejection.retryAfterSec));
        return c.json(rejection.body, rejection.status);
      }
      return c.json(
        result.parkReason === "warmup"
          ? await sendAnswer(auth.teamId, result.id)
          : { id: result.id },
        200,
      );
    } catch (err) {
      if (err instanceof IdempotencyTakeoverError && idemKey) {
        const replay = await beginIdempotent(deps.db, {
          teamId: auth.teamId,
          key: idemKey,
          bodyHash: canonicalBodyHash(body),
        });
        if (replay.kind === "replay" && replay.emailIds[0]) {
          return c.json(await sendAnswer(auth.teamId, replay.emailIds[0]), 200);
        }
        return c.json(
          errorBody(409, "concurrent_idempotent_requests", "Request superseded by a retry"),
          409,
        );
      }
      // A failed request must not brick its idempotency key for the lease.
      if (idemKey) {
        await releaseIdempotent(deps.db, { teamId: auth.teamId, key: idemKey }).catch(() => {});
      }
      throw err;
    }
  });

  const jsonErr = (description: string) => ({
    content: { "application/json": { schema: errorSchema } },
    description,
  });

  const batchRoute = createRoute({
    method: "post",
    path: "/emails/batch",
    request: {
      body: { content: { "application/json": { schema: batchEmailRequestSchema } } },
    },
    responses: {
      200: {
        content: { "application/json": { schema: batchEmailResponseSchema } },
        description: "Batch accepted",
      },
      403: jsonErr("Restricted API key"),
      404: jsonErr("Not found"),
      409: jsonErr("Idempotency conflict"),
      422: jsonErr("Validation error"),
      429: jsonErr("Sending quota exceeded"),
    },
  });

  // One parsed batch item's business rules, no writes; `undeliverable` is
  // its first recipient the batch-wide domain check refused. A failure
  // carries the strict-mode status so strict can answer with it verbatim
  // while permissive downgrades it to a per-index error.
  type BatchItemVerdict =
    | { payload: AcceptEmailPayload }
    | { status: 403 | 404 | 422; name: string; message: string };

  const validateBatchItem = async (
    auth: ApiKeyAuth,
    body: SendEmailRequest,
    undeliverable: UndeliverableRecipient | undefined,
  ): Promise<BatchItemVerdict> => {
    if (body.topic_id != null && !(await findTeamTopic(deps.db, auth.teamId, body.topic_id))) {
      return { status: 404, name: "not_found", message: "Topic not found" };
    }
    const reserved = reservedSenderRefusal(body.from, deps.onboardingEmailFrom);
    if (reserved) return { status: 422, ...reserved };
    if (isSharedInboxSender(body.from, deps.sharedInboxDomain)) {
      const { name, message } = sharedSenderRefusal.body;
      return { status: 403, name, message };
    }
    const domain = await verifySenderDomain(deps.db, auth.teamId, body.from);
    if (!domain.ok) {
      return {
        status: 422,
        name: "validation_error",
        message:
          domain.reason === "invalid_sender"
            ? 'from must be a single address like ada@example.com or "Ada Lovelace" <ada@example.com>; quote a display name that contains a comma'
            : `The ${domain.fromDomain} domain is not verified for this team`,
      };
    }
    if (keyForbidsSendingDomain(auth, domain.domainId)) {
      return { status: 403, name: "restricted_api_key", message: RESTRICTED_DOMAIN_MESSAGE };
    }
    const payload = toAcceptPayload(body, domain.domainId);
    const maxBytes = exceededSendSize(payload);
    if (maxBytes !== null) {
      const { body: rejected } = acceptRejection({
        ok: false,
        reason: "attachments_too_large",
        maxBytes,
      });
      return { status: 422, name: "validation_error", message: rejected.message };
    }
    if (undeliverable) {
      return {
        status: 422,
        name: "validation_error",
        message: undeliverableRecipientMessage(undeliverable, { forSend: true }),
      };
    }
    // Suppression (and topic opt-outs, which drop identically) is resolved
    // up front too, so an all-suppressed item fails at validation instead of
    // leaving earlier items accepted.
    const recipients = [...new Set([...body.to, ...(body.cc ?? []), ...(body.bcc ?? [])])];
    const suppressed = await findSuppressed(deps.db, auth.teamId, recipients, {
      transactional: body.topic_id == null,
    });
    if (body.topic_id != null) {
      const optedOut = await findTopicOptOuts(deps.db, auth.teamId, body.topic_id, recipients);
      for (const r of optedOut) suppressed.add(r);
    }
    if (body.to.every((r) => suppressed.has(r))) {
      return {
        status: 422,
        name: "all_recipients_suppressed",
        message: "All recipients are suppressed",
      };
    }
    return { payload };
  };

  app.openapi(batchRoute, async (c) => {
    const auth = c.get("auth");
    const items = c.req.valid("json");
    // Resend's x-batch-validation switch: strict (default) fails the whole
    // batch on the first invalid item; permissive accepts the valid subset
    // and reports the rest as per-index errors.
    const permissive = c.req.header("x-batch-validation")?.toLowerCase() === "permissive";

    // Idempotency first, as in single send: a replay must return the stored
    // response even if a recipient was suppressed or refused after the
    // original batch.
    const idemKey = c.req.header("idempotency-key") ?? null;
    if (idemKey) {
      const begin = await beginIdempotent(deps.db, {
        teamId: auth.teamId,
        key: idemKey,
        bodyHash: canonicalBodyHash(items),
      });
      if (begin.kind === "replay") {
        return c.json({ data: await sendAnswers(deps.db, auth.teamId, begin.emailIds) }, 200);
      }
      if (begin.kind === "conflict") {
        return c.json(
          errorBody(
            409,
            "invalid_idempotent_request",
            "Idempotency key was used with a different payload",
          ),
          409,
        );
      }
      if (begin.kind === "in_flight") {
        return c.json(
          errorBody(
            409,
            "concurrent_idempotent_requests",
            "A request with this idempotency key is still processing",
          ),
          409,
        );
      }
    }

    try {
      // Pass 1 — validate every item with no writes. Every item is parsed
      // first, so one recipient-domain check covers the whole batch.
      const parsed = items.map((raw) => sendEmailRequestSchema.safeParse(raw));
      const recipients = parsed.flatMap((p, index) =>
        p.success
          ? [...p.data.to, ...(p.data.cc ?? []), ...(p.data.bcc ?? [])].map((address) => ({
              index,
              address,
            }))
          : [],
      );
      const undeliverable = new Map<number, UndeliverableRecipient>();
      for (const hit of await undeliverableRecipients(recipients.map((r) => r.address))) {
        const index = recipients[hit.index]?.index;
        if (index !== undefined && !undeliverable.has(index)) undeliverable.set(index, hit);
      }
      const payloads: { payload: AcceptEmailPayload; index: number }[] = [];
      const itemErrors: { index: number; message: string }[] = [];
      for (const [i, p] of parsed.entries()) {
        const verdict: BatchItemVerdict = p.success
          ? await validateBatchItem(auth, p.data, undeliverable.get(i))
          : { status: 422, name: "validation_error", message: validationMessage(p.error) };
        if ("payload" in verdict) {
          payloads.push({ payload: verdict.payload, index: i });
        } else if (permissive) {
          itemErrors.push({ index: i, message: verdict.message });
        } else {
          if (idemKey) await releaseIdempotent(deps.db, { teamId: auth.teamId, key: idemKey });
          return c.json(
            errorBody(verdict.status, verdict.name, `emails.${i}: ${verdict.message}`),
            verdict.status,
          );
        }
      }

      // Pass 2 — accept every validated item in ONE transaction so the batch is
      // all-or-nothing, like single-send: a failure after item k rolls back
      // items 1..k, so a retry can never re-send what a prior attempt already
      // committed. Idempotency completion is recorded in the same transaction;
      // enqueue happens only after commit (reconcile re-enqueues any lost job).
      const quota = teamQuota(auth.billing, deps.isCloud);
      const webhooks = webhookBatch(deps.enqueueWebhookDeliveries);
      const accepted = await deps.db.transaction(async (dbTx) => {
        const txDb = dbTx as unknown as Db;
        const out: {
          id: string;
          parked: boolean;
          startAfter?: Date;
          index: number;
          day: string;
          at: Date;
          recipientCount: number;
          domainId: string | null;
          domain: string;
        }[] = [];
        let underReview = false;
        for (const { payload, index } of payloads) {
          const result = await acceptEmail(deps, auth, payload, {
            tx: txDb,
            quota: "deferred",
            parkUnderReview: true,
            webhooks: webhooks.collect,
            recipientsChecked: true,
          });
          if (!result.ok) throw new AcceptRejectedError(result, index);
          underReview ||= result.underReview;
          out.push({
            id: result.id,
            parked: false,
            index,
            day: result.day,
            at: result.at,
            recipientCount: result.recipientCount,
            domainId: payload.domainId,
            domain: senderDomain(payload.from) ?? payload.from,
            ...(payload.scheduledAt ? { startAfter: payload.scheduledAt } : {}),
          });
        }
        // One reservation for the whole batch, after the inserts: the team's
        // counter row is shared with every send lane and event, so it is
        // locked for one statement and the commit instead of the whole loop.
        // One reservation per delivery day, days in one global order so two
        // concurrent batches never lock the team's counter rows in opposite
        // orders. A monthly plan reserves each day's group against the same
        // period row, so the daily mirror lands on each item's own day like a
        // single send's would.
        const groups = [...new Set(out.map((o) => o.day))]
          .sort()
          .map((day) => out.filter((o) => o.day === day));
        for (const items of groups) {
          const first = items[0];
          if (!first) continue;
          // Items in one group share a delivery day; the first one's instant
          // places the hourly mirror like a single send's would.
          const { at } = first;
          const reservation = await reserveQuota(txDb, {
            teamId: auth.teamId,
            count: items.reduce((n, o) => n + o.recipientCount, 0),
            quota,
            day: first.day,
            at,
          });
          if (reservation.reserved) continue;
          // Nothing parks for a month: a monthly plan at its included volume
          // with overage off refuses the whole batch. A full day under an
          // operator ceiling is the daily case below, tail parked.
          if (quota.kind === "month" && reservation.cap !== "day") {
            throw new AcceptRejectedError(
              {
                ok: false,
                reason: "monthly_quota_exceeded",
                periodEnd: quota.periodEnd,
                overage: quota.overage,
              },
              first.index,
            );
          }
          // The whole batch did not fit the day: the longest run of items
          // that does, in request order, still goes out, and only the tail
          // parks, as a per-item reservation would have done.
          let toPark = items;
          const room = quotaRoom(reservation) ?? 0;
          let sum = 0;
          let fit = 0;
          for (const o of items) {
            if (sum + o.recipientCount > room) break;
            sum += o.recipientCount;
            fit += 1;
          }
          if (fit > 0) {
            const head = await reserveQuota(txDb, {
              teamId: auth.teamId,
              count: sum,
              quota,
              day: first.day,
              at,
            });
            if (head.reserved) toPark = items.slice(fit);
          }
          if (quota.kind === "day") {
            if ((await countParked(txDb, auth.teamId)) >= quota.limit * QUOTA_BACKLOG_DAYS) {
              throw new AcceptRejectedError(
                { ok: false, reason: "quota_backlog_full" },
                first.index,
              );
            }
          }
          await txDb
            .update(schema.emails)
            .set({ latestStatus: "queued_quota" })
            .where(
              inArray(
                schema.emails.id,
                toPark.map((o) => o.id),
              ),
            );
          for (const o of toPark) o.parked = true;
        }
        if (underReview) {
          // A review hold parks the batch as it parks a single send: charged
          // above, so a cap refuses it as usual, then handed back, since a
          // parked row holds no reservation; the drain charges it on release.
          for (const o of out) {
            if (o.parked) continue;
            await releaseQuota(txDb, {
              teamId: auth.teamId,
              count: o.recipientCount,
              quota,
              day: o.day,
              at: o.at,
            });
            o.parked = true;
          }
          await txDb
            .update(schema.emails)
            .set({ latestStatus: "queued_quota", parkReason: "review", parkedAt: new Date() })
            .where(
              inArray(
                schema.emails.id,
                out.map((o) => o.id),
              ),
            );
          if ((await countParked(txDb, auth.teamId)) > reviewBacklogLimit(quota)) {
            throw new AcceptRejectedError(
              { ok: false, reason: "quota_backlog_full" },
              out[0]?.index ?? 0,
            );
          }
        }
        // The new-account limit and the warm-up after the plan, each item as
        // its own send would meet them.
        for (const o of out) {
          if (o.parked) continue;
          const send = {
            teamId: auth.teamId,
            count: o.recipientCount,
            quota,
            day: o.day,
            at: o.at,
          };
          const newAccount = await admitNewAccount(txDb, send);
          if (!newAccount.admitted) {
            await releaseQuota(txDb, send);
            await txDb
              .update(schema.emails)
              .set({
                latestStatus: "queued_quota",
                parkReason: "new_account",
                parkedAt: new Date(),
              })
              .where(eq(schema.emails.id, o.id));
            o.parked = true;
            continue;
          }
          const warmup = await enforceDomainWarmup(txDb, { ...send, domainId: o.domainId });
          if (warmup.kind === "send") continue;
          if (newAccount.cap) await releaseNewAccount(txDb, newAccount.cap, o.recipientCount);
          if (warmup.kind === "backlog_full") {
            const { cap, waiting } = warmup;
            throw new AcceptRejectedError(
              { ok: false, reason: "warmup_backlog_full", domain: o.domain, cap, waiting },
              o.index,
            );
          }
          await txDb
            .update(schema.emails)
            .set({ latestStatus: "queued_quota", parkReason: "warmup" })
            .where(eq(schema.emails.id, o.id));
          o.parked = true;
        }
        if (idemKey) {
          const recorded = await completeIdempotent(txDb, {
            teamId: auth.teamId,
            key: idemKey,
            emailIds: out.map((o) => o.id),
          });
          // Another owner recorded first: abort so this batch commits nothing.
          if (!recorded) throw new IdempotencyTakeoverError();
        }
        return out;
      });
      for (const item of accepted) {
        if (item.parked) continue;
        const bulk = noteTransactionalSends(auth.teamId);
        try {
          await deps.enqueueEmailSend(item.id, {
            ...(item.startAfter ? { startAfter: item.startAfter } : {}),
            ...(bulk ? { bulk } : {}),
          });
        } catch (err) {
          console.error("batch email.send enqueue failed; reconcile sweep will recover", err);
        }
      }
      await webhooks.flush();
      const ids = accepted.map((o) => o.id);
      return c.json(
        {
          data: accepted.some((o) => o.parked)
            ? await sendAnswers(deps.db, auth.teamId, ids)
            : ids.map((id) => ({ id })),
          // The SDK's permissive response type requires `errors`, empty or not.
          ...(permissive ? { errors: itemErrors } : {}),
        },
        200,
      );
    } catch (err) {
      if (err instanceof IdempotencyTakeoverError && idemKey) {
        const replay = await beginIdempotent(deps.db, {
          teamId: auth.teamId,
          key: idemKey,
          bodyHash: canonicalBodyHash(items),
        });
        if (replay.kind === "replay") {
          return c.json({ data: await sendAnswers(deps.db, auth.teamId, replay.emailIds) }, 200);
        }
        return c.json(
          errorBody(409, "concurrent_idempotent_requests", "Request superseded by a retry"),
          409,
        );
      }
      // The single transaction rolled back, so nothing was committed; releasing
      // the key lets a clean retry replay the whole batch without double-sending.
      if (idemKey) {
        await releaseIdempotent(deps.db, { teamId: auth.teamId, key: idemKey }).catch(() => {});
      }
      if (err instanceof AcceptRejectedError) {
        const rejection = acceptRejection(err.result);
        if (rejection.retryAfterSec) c.header("retry-after", String(rejection.retryAfterSec));
        // The team's admission refuses the whole batch, not the item it met first.
        const teamRefusal =
          err.result.reason === "team_suspended" || err.result.reason === "sending_paused";
        return c.json(
          teamRefusal
            ? rejection.body
            : { ...rejection.body, message: `emails.${err.index}: ${rejection.body.message}` },
          rejection.status,
        );
      }
      throw err;
    }
  });

  const cancelRoute = createRoute({
    method: "post",
    path: "/emails/{id}/cancel",
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      200: {
        content: { "application/json": { schema: cancelEmailResponseSchema } },
        description: "Email canceled",
      },
      404: jsonErr("Not found"),
      422: jsonErr("Not cancelable"),
    },
  });

  app.openapi(cancelRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const [email] = await deps.db
      .select({ id: schema.emails.id })
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.id, id),
          eq(schema.emails.teamId, auth.teamId),
          ...emailScopeConditions(auth),
        ),
      );
    // Cross-team / out-of-scope / unknown id is a 404 (never reveals another
    // team's email).
    if (!email) return c.json(errorBody(404, "not_found", "Email not found"), 404);
    // Atomic flip guarded like the send handler's claim (not-yet-sendable AND
    // sent_at IS NULL): a cancel racing the send loses cleanly — whichever
    // update commits first, the other's WHERE no longer matches. A scheduled
    // email parked over quota sits in queued_quota until the nightly drain, so
    // both pre-send states are cancelable. Requiring scheduled_at excludes
    // immediate sends, which Resend cannot cancel.
    const [row] = await deps.db
      .update(schema.emails)
      .set({ latestStatus: "canceled" })
      .where(
        and(
          eq(schema.emails.id, id),
          eq(schema.emails.teamId, auth.teamId),
          inArray(schema.emails.latestStatus, ["queued", "queued_quota"]),
          isNull(schema.emails.sentAt),
          isNotNull(schema.emails.scheduledAt),
        ),
      )
      .returning({ id: schema.emails.id });
    if (!row) {
      return c.json(
        errorBody(
          422,
          "validation_error",
          "Only scheduled emails that have not been sent can be canceled",
        ),
        422,
      );
    }
    return c.json({ object: "email" as const, id: row.id }, 200);
  });

  const updateEmailRoute = createRoute({
    method: "patch",
    path: "/emails/{id}",
    request: {
      params: z.object({ id: z.uuid() }),
      body: { content: { "application/json": { schema: updateEmailRequestSchema } } },
    },
    responses: {
      200: {
        content: { "application/json": { schema: updateEmailResponseSchema } },
        description: "Email rescheduled",
      },
      404: jsonErr("Not found"),
      422: jsonErr("Not reschedulable"),
    },
  });

  app.openapi(updateEmailRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const [email] = await deps.db
      .select({
        id: schema.emails.id,
        createdAt: schema.emails.createdAt,
        scheduledAt: schema.emails.scheduledAt,
        to: schema.emails.to,
        cc: schema.emails.cc,
        bcc: schema.emails.bcc,
      })
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.id, id),
          eq(schema.emails.teamId, auth.teamId),
          ...emailScopeConditions(auth),
        ),
      );
    // Cross-team / out-of-scope / unknown id is a 404 (never reveals another
    // team's email).
    if (!email) return c.json(errorBody(404, "not_found", "Email not found"), 404);
    // Schema-validated, so this always resolves (the guard only satisfies the
    // type); re-resolved here because the wire value may be relative.
    const scheduledAt = parseScheduledAt(body.scheduled_at);
    if (!scheduledAt) {
      return c.json(
        errorBody(422, "validation_error", `scheduled_at must be ${SCHEDULED_AT_FORMS}`),
        422,
      );
    }
    // The 30-day cap is anchored at creation, not at each reschedule: chained
    // reschedules must not keep a body out of the retention purge forever.
    if (scheduledAt.getTime() > email.createdAt.getTime() + 30 * DAY_MS) {
      return c.json(
        errorBody(
          422,
          "validation_error",
          "scheduled_at cannot be more than 30 days after the email was created",
        ),
        422,
      );
    }
    // Same state gate as cancel: only a scheduled email nothing has claimed
    // can move — a reschedule racing the send loses cleanly (the WHERE no
    // longer matches once the sender claims sentAt).
    const row = await deps.db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      const [moved] = await txDb
        .update(schema.emails)
        .set({ scheduledAt })
        .where(
          and(
            eq(schema.emails.id, id),
            eq(schema.emails.teamId, auth.teamId),
            inArray(schema.emails.latestStatus, ["queued", "queued_quota"]),
            isNull(schema.emails.sentAt),
            isNotNull(schema.emails.scheduledAt),
          ),
        )
        .returning({ id: schema.emails.id, latestStatus: schema.emails.latestStatus });
      // A move onto another UTC day is charged to that day too: left
      // uncharged, rows charged across many days could all go out on one.
      // No day is ever refunded. The row does not record which day holds
      // its charge, and while its first job waits the queue drops the new
      // one, so a move back earlier still sends at the first time: a refund
      // there would let one day's cap be spent twice.
      if (moved?.latestStatus !== "queued") return moved;
      const now = new Date();
      const after = quotaChargeAt(scheduledAt, now);
      const sameDay =
        email.scheduledAt !== null &&
        email.scheduledAt > now &&
        utcDay(email.scheduledAt) === utcDay(after);
      const quota = teamQuota(auth.billing, deps.isCloud);
      // Only a day's cap is at stake: a monthly period counted the email at accept.
      if (
        sameDay ||
        quota.kind === "none" ||
        (quota.kind === "month" && quota.dailyCeiling == null)
      ) {
        return moved;
      }
      const units = countDistinctRecipients(email.to, email.cc, email.bcc);
      const reservation = await reserveDailyQuota(txDb, {
        teamId: auth.teamId,
        count: units,
        limit: quota.kind === "day" ? quota.limit : null,
        hardLimit: quota.dailyCeiling ?? null,
        pool: quota.kind === "day" ? quota.pool : undefined,
        day: utcDay(after),
        at: after,
      });
      if (reservation.reserved) return moved;
      // The day is full: parked like an over-cap accept. The drain charges
      // it again on release, the billing period included.
      if (quota.kind === "month") {
        await releasePeriodCount(txDb, {
          teamId: auth.teamId,
          count: units,
          periodStart: quota.periodStart,
        });
      }
      await transitionQueueState(txDb, moved.id, { from: "queued", to: "queued_quota" });
      return { ...moved, latestStatus: "queued_quota" as const };
    });
    if (!row) {
      return c.json(
        errorBody(
          422,
          "validation_error",
          "Only scheduled emails that have not been sent can be rescheduled",
        ),
        422,
      );
    }
    // Best-effort nudge at the new due time; quota-parked rows wait for the
    // midnight drain instead, like at accept. While the original job is still
    // queued the dedupe key collapses this send, so a move to an EARLIER time
    // takes effect only when that job fires (the row is then already due); a
    // LATER time is exact — the send handler defers to scheduled_at.
    if (row.latestStatus === "queued") {
      try {
        await deps.enqueueEmailSend(row.id, { startAfter: scheduledAt });
      } catch (err) {
        console.error("email reschedule enqueue failed; reconcile sweep will recover", err);
      }
    }
    return c.json({ object: "email" as const, id: row.id }, 200);
  });

  // Before GET /emails/{id}: Hono tries routes in registration order, and
  // that route would claim /emails/receiving as an id.
  registerReceivingRoutes(app, deps, {
    requireFullAccess,
    refuseDownload: (c) =>
      authFailure(c, "invalid_download_link", "This download link is invalid or has expired", 403),
  });
  if (deps.receiving) registerMxIngestRoutes(app, deps, deps.receiving);

  // SECURITY: reads return decrypted bodies and the whole team archive, so
  // they are management surface — a sending_access key gets a 403 here even
  // though the rest of /emails is open to it.
  const getRoute = createRoute({
    method: "get",
    path: "/emails/{id}",
    middleware: [requireFullAccess],
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      200: {
        content: { "application/json": { schema: getEmailResponseSchema } },
        description: "Email",
      },
      403: jsonErr("Restricted API key"),
      404: {
        content: { "application/json": { schema: errorSchema } },
        description: "Not found",
      },
    },
  });

  app.openapi(getRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const [email] = await deps.db
      .select(emailReadColumns)
      .from(schema.emails)
      .where(and(eq(schema.emails.id, id), eq(schema.emails.teamId, auth.teamId)));
    if (!email) {
      return c.json(errorBody(404, "not_found", "Email not found"), 404);
    }
    let html: string | null = null;
    let text: string | null = null;
    const { bodyCiphertext, bodyIv, bodyWrappedDek, bodyKeyVersion } = email;
    if (bodyCiphertext && bodyIv && bodyWrappedDek && bodyKeyVersion !== null) {
      try {
        const body = await decryptEmailBody(
          {
            ciphertext: bodyCiphertext,
            iv: bodyIv,
            wrappedDek: bodyWrappedDek,
            keyVersion: bodyKeyVersion,
          },
          deps.keyring,
          { teamId: auth.teamId, rowId: email.id },
        );
        html = body.html;
        text = body.text;
      } catch {
        // Corrupt or purged body must not 500 the metadata read.
      }
    }
    const insights = await findEmailInsights(deps.db, auth.teamId, email);
    const waits = await emailWaits(deps.db, auth.teamId, deps.isCloud, [email]);
    return c.json(
      {
        object: "email" as const,
        id: email.id,
        from: email.from,
        to: email.to,
        cc: email.cc ?? null,
        bcc: email.bcc ?? null,
        reply_to: email.replyTo ?? null,
        subject: email.subject,
        html,
        text,
        created_at: email.createdAt.toISOString(),
        scheduled_at: email.scheduledAt?.toISOString() ?? null,
        // Unsent emails get a placeholder so the field (required by the SDK)
        // is always present.
        message_id: email.sesMessageId
          ? sesMessageIdHeader(email.sesMessageId)
          : `<${email.id}@unsent.millionsend>`,
        last_event: wireLastEvent(email.latestStatus),
        ...(waits.get(email.id) ?? NOT_WAITING),
        score: insights ? insights.scoreTenths / 10 : null,
      },
      200,
    );
  });

  const getInsightsRoute = createRoute({
    method: "get",
    path: "/emails/{id}/insights",
    middleware: [requireFullAccess],
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      200: {
        content: { "application/json": { schema: emailInsightsResponseSchema } },
        description: "Best-practice check results and score computed when the email was sent",
      },
      403: jsonErr("Restricted API key"),
      404: jsonErr("Not found"),
    },
  });

  app.openapi(getInsightsRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const [email] = await deps.db
      .select({ id: schema.emails.id, broadcastId: schema.emails.broadcastId })
      .from(schema.emails)
      .where(and(eq(schema.emails.id, id), eq(schema.emails.teamId, auth.teamId)));
    if (!email) return c.json(errorBody(404, "not_found", "Email not found"), 404);
    const insights = await findEmailInsights(deps.db, auth.teamId, email);
    if (!insights) {
      return c.json(
        errorBody(404, "not_found", "Insights are not available for this email yet"),
        404,
      );
    }
    return c.json(
      {
        object: "email_insights" as const,
        email_id: email.id,
        score: insights.scoreTenths / 10,
        score_version: insights.scoreVersion,
        band: scoreBand(insights.scoreTenths),
        marketing: insights.marketing,
        html_size_bytes: insights.htmlSizeBytes,
        computed_at: insights.computedAt.toISOString(),
        checks: insights.checks.map((check) => ({
          id: check.id,
          severity: check.severity,
          status: check.status,
          penalty: check.penaltyHundredths / 100,
          ...(check.detail ? { detail: check.detail } : {}),
        })),
      },
      200,
    );
  });

  const deliverabilityRoute = createRoute({
    method: "get",
    path: "/deliverability",
    responses: {
      200: {
        content: { "application/json": { schema: deliverabilityResponseSchema } },
        description: "Account deliverability score over the trailing 30 days",
      },
      403: jsonErr("Restricted API key"),
    },
  });

  app.openapi(deliverabilityRoute, async (c) => {
    const auth = c.get("auth");
    const score = await fetchAccountScore(deps.db, auth.teamId);
    const tenths = (v: number | null) => (v === null ? null : v / 10);
    return c.json(
      {
        object: "deliverability" as const,
        score: tenths(score.scoreTenths),
        band: score.band,
        content_score: tenths(score.contentScoreTenths),
        outcome_score: tenths(score.outcomeScoreTenths),
        complaint_rate: score.complaintRate,
        hard_bounce_rate: score.hardBounceRate,
        emails_sent: score.sent,
        scored_recipients: score.contentRecipients,
        window_days: score.windowDays,
        insufficient_outcome_data: score.insufficientOutcomeData,
        guardrail_status: score.guardrailStatus,
        score_version: score.scoreVersion,
      },
      200,
    );
  });

  const listEmailsRoute = createRoute({
    method: "get",
    path: "/emails",
    description: KEYSET_LIST_DESCRIPTION,
    middleware: [requireFullAccess],
    request: { query: listQuerySchema },
    responses: {
      200: {
        content: { "application/json": { schema: listEmailsResponseSchema } },
        description: "Emails",
      },
      403: jsonErr("Restricted API key"),
      422: {
        content: { "application/json": { schema: errorSchema } },
        description: "Validation error",
      },
    },
  });

  app.openapi(listEmailsRoute, async (c) => {
    const auth = c.get("auth");
    const t = schema.emails;
    const page = await keysetPage({
      query: c.req.valid("query"),
      createdAt: t.createdAt,
      id: t.id,
      loadCursor: async (id) =>
        (
          await deps.db
            .select({ createdAt: t.createdAt, id: t.id })
            .from(t)
            .where(and(eq(t.id, id), eq(t.teamId, auth.teamId)))
        )[0],
      loadRows: (cond, orderBy, take) =>
        deps.db
          .select(emailReadColumns)
          .from(t)
          .where(and(eq(t.teamId, auth.teamId), cond))
          .orderBy(...orderBy)
          .limit(take),
    });
    if (page === "bad_cursor") {
      return c.json(
        errorBody(
          422,
          "validation_error",
          "invalid pagination cursor: after and before take the id of an item this list returned",
        ),
        422,
      );
    }
    const waits = await emailWaits(deps.db, auth.teamId, deps.isCloud, page.rows);
    return c.json(
      {
        object: "list" as const,
        data: page.rows.map((email) => ({
          id: email.id,
          from: email.from,
          to: email.to,
          cc: email.cc ?? null,
          bcc: email.bcc ?? null,
          reply_to: email.replyTo ?? null,
          subject: email.subject,
          created_at: email.createdAt.toISOString(),
          scheduled_at: email.scheduledAt?.toISOString() ?? null,
          last_event: wireLastEvent(email.latestStatus),
          ...(waits.get(email.id) ?? NOT_WAITING),
        })),
        has_more: page.hasMore,
      },
      200,
    );
  });

  const deleteEmailRoute = createRoute({
    method: "delete",
    path: "/emails/{id}",
    middleware: [requireFullAccess],
    request: { params: z.object({ id: z.uuid() }) },
    responses: {
      200: {
        content: { "application/json": { schema: removeEmailResponseSchema } },
        description: "Email deleted, including its events",
      },
      403: jsonErr("Restricted API key"),
      404: jsonErr("Not found"),
    },
  });

  app.openapi(deleteEmailRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    // Hard delete: events cascade with the row. A queued email whose row
    // vanishes is skipped by the send handler, so deletion is safe in any
    // state. Not part of Resend's surface.
    const [row] = await deps.db
      .delete(schema.emails)
      .where(
        and(
          eq(schema.emails.id, id),
          eq(schema.emails.teamId, auth.teamId),
          ...emailScopeConditions(auth),
        ),
      )
      .returning({ id: schema.emails.id });
    if (!row) return c.json(errorBody(404, "not_found", "Email not found"), 404);
    return c.json({ object: "email" as const, id: row.id, deleted: true as const }, 200);
  });

  // MCP needs APP_BASE_URL twice over: it is the OAuth issuer and the base
  // the canonical resource URL derives from. Without it there is no /mcp.
  if (deps.appBaseUrl) registerMcp(app, deps, deps.appBaseUrl);

  if (deps.cloudflareEvents) registerCloudflareEventsRoute(app, deps.cloudflareEvents);

  const sns = deps.sns;
  if (sns) {
    // SES event ingestion. No API-key auth: the SNS signature (verified
    // against Amazon's cert on an allowlisted host, plus the topic
    // allowlist) IS the authentication. Everything in the body is untrusted
    // until verifySnsMessage says otherwise.
    app.post("/ses/events", async (c) => {
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json(errorBody(400, "invalid_payload", "Body must be JSON"), 400);
      }
      const parsed = snsMessageSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json(errorBody(400, "invalid_payload", "Not an SNS message"), 400);
      }
      const msg: SnsMessage = parsed.data;
      const verdict = await verifySnsMessage(msg, {
        fetchCert: sns.fetchCert,
        allowedTopicArns: sns.allowedTopicArns,
      });
      if (!verdict.ok) {
        // The reason and topic are the operator's only trace: this route is
        // excluded from the request log, and SNS just retries silently.
        console.warn(`ses/events: SNS message rejected (${verdict.reason}) from ${msg.TopicArn}`);
        return c.json(errorBody(403, "forbidden", "SNS message rejected"), 403);
      }

      if (msg.Type === "SubscriptionConfirmation") {
        // Fetch only AWS's own URL — a signed message from an allowlisted
        // topic still doesn't get to point us at arbitrary hosts.
        if (!msg.SubscribeURL || !isAllowedSnsUrl(msg.SubscribeURL)) {
          return c.json(errorBody(400, "invalid_payload", "SubscribeURL rejected"), 400);
        }
        await (sns.confirmSubscription ?? fetchSubscribeUrl)(msg.SubscribeURL);
        return c.json({ ok: true }, 200);
      }

      if (msg.Type === "Notification") {
        let inner: unknown;
        try {
          inner = JSON.parse(msg.Message);
        } catch {
          // Verified but not JSON: ack so SNS stops redelivering something
          // a retry can never fix.
          return c.json({ ok: true }, 200);
        }
        const event = parseSesEvent(inner);
        if (event) {
          // The SNS MessageId dedupes redeliveries twice over: as the queue
          // singletonKey while a job is queued, and durably in the handler
          // via the unique email_events.sns_message_id.
          await sns.enqueueSesEvent(
            { ...event, occurredAt: event.occurredAt.toISOString() },
            msg.MessageId,
          );
        }
        return c.json({ ok: true }, 200);
      }

      // UnsubscribeConfirmation: acknowledged, nothing to do.
      return c.json({ ok: true }, 200);
    });
  }

  return app;
}
