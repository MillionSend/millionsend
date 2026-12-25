import { z } from "@hono/zod-openapi";
import {
  attachmentVerdict,
  CONTACT_PROPERTY_KEY_MAX_LENGTH,
  CONTACT_PROPERTY_MAX_KEYS,
  CONTACT_PROPERTY_TYPES,
  CONTACT_PROPERTY_VALUE_MAX_LENGTH,
  customHeaderIssues,
  DAY_MS,
  EXTRACTED_TEXT_MAX_CHARS,
  formatMailbox,
  hasHeaderControlChar,
  INBOX_WARNINGS,
  isReservedTagName,
  LONG_POLL_MAX_SECONDS,
  MAX_SUBJECT_LENGTH,
  MEDIA_TYPE_TOKEN,
  parseMailbox,
  parseScheduledAt,
  parseSingleSender,
  QUARANTINE_REASONS,
  RESERVED_TAG_PREFIX,
  SCHEDULED_AT_FORMS,
  SCREENING_VERDICTS,
  SEGMENT_FILTER_MAX_CONDITIONS,
  SEGMENT_FILTER_VALUE_MAX_LENGTH,
  SENDER_TRUSTS,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_ROTATION_DEFAULT_OVERLAP_HOURS,
  WEBHOOK_ROTATION_MAX_OVERLAP_HOURS,
} from "@millionsend/core";

/**
 * Wire-compatible with Resend's documented /emails surface
 * (docs/resend-compatibility.md): field names, shapes, and error format must
 * not drift — the contract test runs the official `resend` SDK against us.
 */

/**
 * SECURITY: every recipient is a trust boundary too — suppression, opt-out
 * and quota checks all key off the parsed address, so an entry the MIME
 * builder would split into several mailboxes ('a@x.com, b@y.com <c@z.com>')
 * must be rejected outright. Stored in the canonical single-mailbox form.
 */
const emailAddress = z.string().transform((v, ctx) => {
  const mailbox = parseMailbox(v);
  if (!mailbox) {
    ctx.addIssue({ code: "custom", message: "must be a single valid email address" });
    return z.NEVER;
  }
  return formatMailbox(mailbox);
});

/**
 * SECURITY: `from` is a trust boundary — multi-mailbox or ambiguous input
 * (e.g. 'Acme <evil@a.test> <ok@b.test>') could pass domain verification for
 * one address yet be emitted as the other, so it must parse as exactly one
 * mailbox (parseSingleSender, the same parser verifySenderDomain uses).
 */
const fromAddress = z.string().refine((v) => parseSingleSender(v) !== null, {
  message:
    'from must be a single address like ada@example.com or "Ada Lovelace" <ada@example.com>; quote a display name that contains a comma',
});

// Shape first (string | string[]), addresses second, so a bad entry reports
// its own message instead of the union's generic "Invalid input".
const recipientList = z
  .union([z.string(), z.array(z.string()).min(1).max(50)])
  .transform((v) => (Array.isArray(v) ? v : [v]))
  .pipe(z.array(emailAddress));

/** SES rejects a message with more destinations than this, across to+cc+bcc. */
export const MAX_RECIPIENTS_PER_EMAIL = 50;

// Strict base64 with the length check below: canonical alphabet, correct
// padding, no whitespace. No nested quantifier: grouping by four made V8's
// backtracking overflow the stack on attachments of a few MiB.
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// RFC 7231 media type: type "/" subtype, optional ; token=token|"quoted" parameters.
const MEDIA_TYPE_RE = new RegExp(
  `^${MEDIA_TYPE_TOKEN}/${MEDIA_TYPE_TOKEN}(?:\\s*;\\s*${MEDIA_TYPE_TOKEN}=(?:${MEDIA_TYPE_TOKEN}|"[^"\\r\\n]*"))*$`,
);

/**
 * Wire shape from resend's parseEmailToApiOptions. Only inline base64
 * `content` is supported: a `path` URL would have the server fetch an
 * attacker-chosen location (SSRF), so it is rejected and never fetched.
 * `filename` may be null, false or absent and `content_id` names an inline
 * part: emails.receiving.forward() re-sends a received message's parts that
 * way, and postal-mime reads an unnamed part's filename as null. Program
 * files are refused here for every team (attachmentVerdict), so the sender
 * hears it now instead of from a send that fails at SES later.
 */
export const attachmentSchema = z
  .object({
    filename: z
      .union([z.string().min(1).max(1000), z.literal(false)])
      .nullable()
      .optional(),
    content: z.string().optional(),
    content_type: z.string().optional(),
    content_id: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('Inline part: the HTML shows it with <img src="cid:<content_id>">'),
    path: z.string().optional(),
  })
  .superRefine((a, ctx) => {
    if (typeof a.filename === "string" && hasHeaderControlChar(a.filename)) {
      ctx.addIssue({
        code: "custom",
        path: ["filename"],
        message: "filename must not contain control characters",
      });
    }
    if (a.content_id !== undefined && hasHeaderControlChar(a.content_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["content_id"],
        message: "content_id must not contain control characters",
      });
    }
    if (a.content_type !== undefined && !MEDIA_TYPE_RE.test(a.content_type)) {
      ctx.addIssue({
        code: "custom",
        path: ["content_type"],
        message: "content_type must be a media type like application/pdf",
      });
    }
    if (a.path !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "path attachments are not supported — inline the file as base64 content",
      });
      return;
    }
    if (!a.content) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "content is required (base64-encoded file bytes)",
      });
      return;
    }
    if (a.content.length % 4 !== 0 || !BASE64_RE.test(a.content)) {
      ctx.addIssue({ code: "custom", path: ["content"], message: "content must be valid base64" });
      return;
    }
    const verdict = attachmentVerdict({
      filename: typeof a.filename === "string" ? a.filename : undefined,
      contentType: a.content_type,
      bytes: Buffer.from(a.content, "base64"),
    });
    if (verdict.action === "reject") {
      ctx.addIssue({ code: "custom", path: ["filename"], message: verdict.reason });
    }
  });

const customHeadersSchema = z.record(z.string(), z.string()).superRefine((headers, ctx) => {
  for (const issue of customHeaderIssues(headers)) {
    ctx.addIssue({ code: "custom", path: [issue.header], message: issue.message });
  }
});

/**
 * ISO 8601 with offset, or Resend's relative forms ("in 5 mins"). Validated
 * here but kept as the raw string: idempotency hashes the body, and a
 * relative form must hash identically across retries — handlers re-resolve
 * it via parseScheduledAt.
 */
const scheduledAtSchema = z.string().superRefine((v, ctx) => {
  const at = parseScheduledAt(v);
  if (!at) {
    ctx.addIssue({ code: "custom", message: `scheduled_at must be ${SCHEDULED_AT_FORMS}` });
    return;
  }
  // Capped at 30 days ahead (Resend's own limit). Also keeps a scheduled
  // send from outliving the default body-retention window.
  if (at.getTime() > Date.now() + 30 * DAY_MS) {
    ctx.addIssue({
      code: "custom",
      message: "scheduled_at cannot be more than 30 days in the future",
    });
  }
});

export const TEMPLATE_UNSUPPORTED_MESSAGE =
  "template is not supported; an email takes html and/or text";

export const sendEmailRequestSchema = z
  .object({
    from: fromAddress
      .describe(
        'Sender, "Name <user@domain>" or bare address; the domain must be verified for the team',
      )
      .openapi({ example: "Acme <onboarding@acme.dev>" }),
    to: recipientList
      .describe("Recipient address or list of up to 50")
      .openapi({ example: ["success@simulator.amazonses.com"] }),
    subject: z
      .string()
      .min(1)
      .max(MAX_SUBJECT_LENGTH)
      .refine((v) => !hasHeaderControlChar(v), {
        message: "subject must not contain control characters",
      })
      .describe("Subject line"),
    html: z.string().optional().describe("HTML body; at least one of html/text is required"),
    text: z.string().optional().describe("Plain-text body; at least one of html/text is required"),
    cc: recipientList.optional().describe("Cc address or list"),
    bcc: recipientList.optional().describe("Bcc address or list"),
    reply_to: recipientList.optional().describe("Reply-To address or list"),
    scheduled_at: scheduledAtSchema
      .optional()
      .describe(
        `Deliver later: ISO 8601 with offset, or relative like "in 2 hours" (${SCHEDULED_AT_FORMS}); max 30 days ahead`,
      ),
    tags: z
      .array(
        z.object({
          name: z
            .string()
            .min(1)
            .refine((name) => !isReservedTagName(name), {
              message: `tag names starting with ${RESERVED_TAG_PREFIX} are reserved for MillionSend`,
            }),
          value: z.string(),
        }),
      )
      .optional()
      .describe(
        `Key/value labels attached to the email for filtering; names starting with ${RESERVED_TAG_PREFIX}, in any letter case, are reserved`,
      ),
    // Topic-scoped send: recipients opted out of the topic (explicit
    // subscription row, else the topic's default) are dropped at accept
    // exactly like suppression-list hits.
    topic_id: z
      .uuid()
      .nullable()
      .optional()
      .describe(
        "Topic id: recipients opted out of the topic are skipped; a send to one address that is a contact also gets that contact's unsubscribe link",
      ),
    attachments: z
      .array(attachmentSchema)
      .optional()
      .describe("Attachments with base64 content (no remote paths)"),
    headers: customHeadersSchema
      .optional()
      .describe("Extra message headers (transport headers are rejected)"),
    // Declared so the key survives parsing and can be refused loudly; other
    // unknown keys stay silently dropped for Resend compatibility.
    template: z
      .unknown()
      .optional()
      .describe("Not supported: any value is a 422; an email takes html and/or text"),
  })
  .refine((v) => v.template === undefined, {
    message: TEMPLATE_UNSUPPORTED_MESSAGE,
    path: ["template"],
    abort: true,
  })
  .refine((v) => v.html !== undefined || v.text !== undefined, {
    message: "Either html or text must be provided",
  })
  .refine(
    (v) => v.to.length + (v.cc?.length ?? 0) + (v.bcc?.length ?? 0) <= MAX_RECIPIENTS_PER_EMAIL,
    { message: `to, cc and bcc together cannot exceed ${MAX_RECIPIENTS_PER_EMAIL} recipients` },
  )
  .openapi("SendEmailRequest");

export type SendEmailRequest = z.infer<typeof sendEmailRequestSchema>;

/** MillionSend's note on an accepted email that the sending domain's new domain limit holds. */
const newDomainLimitWarningSchema = z
  .object({
    code: z.literal("new_domain_limit"),
    message: z.string(),
    sends_after: z
      .string()
      .describe("The earliest the email goes out by the domain's daily limit (ISO 8601)"),
  })
  .describe(
    "Only on an email the new domain limit holds for later. It is still accepted and goes out on its own.",
  );

export const sendEmailResponseSchema = z
  .object({ id: z.uuid(), warning: newDomainLimitWarningSchema.optional() })
  .openapi("SendEmailResponse");

/**
 * Batch send (resend.batch.send → POST /emails/batch). The SDK posts a bare
 * array of email options, capped at Resend's 100-email limit — an over-cap
 * array is a 422. Items are deliberately untyped here: the handler validates
 * each against sendEmailRequestSchema itself (so batch items carry
 * attachments/headers too — Resend omits attachments only at the type
 * level), because the x-batch-validation header decides whether one invalid
 * item fails the whole batch (strict, the default) or becomes a per-index
 * error while the valid subset is accepted (permissive).
 */
export const batchEmailRequestSchema = z
  .array(z.unknown())
  .min(1)
  .max(100)
  .openapi("BatchEmailRequest");

export const batchEmailResponseSchema = z
  .object({
    data: z.array(z.object({ id: z.uuid(), warning: newDomainLimitWarningSchema.optional() })),
    // Present only in permissive mode: per-item failures by input index.
    errors: z.array(z.object({ index: z.number().int(), message: z.string() })).optional(),
  })
  .openapi("BatchEmailResponse");

export const cancelEmailResponseSchema = z
  .object({ object: z.literal("email"), id: z.uuid() })
  .openapi("CancelEmailResponse");

// PATCH /emails/{id} (resend.emails.update): reschedule a not-yet-sent
// scheduled email.
export const updateEmailRequestSchema = z
  .object({ scheduled_at: scheduledAtSchema })
  .openapi("UpdateEmailRequest");

export const updateEmailResponseSchema = z
  .object({ object: z.literal("email"), id: z.uuid() })
  .openapi("UpdateEmailResponse");

export const removeEmailResponseSchema = z
  .object({ object: z.literal("email"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveEmailResponse");

/** Why a queued email waits, as GET /emails and GET /emails/{id} say it. */
export const QUEUED_REASONS = [
  "new_domain_limit",
  "new_account_limit",
  "warming_up",
  "daily_quota",
  "monthly_quota",
  "capacity",
] as const;

const emailListItemSchema = z.object({
  id: z.uuid(),
  from: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()).nullable(),
  bcc: z.array(z.string()).nullable(),
  reply_to: z.array(z.string()).nullable(),
  subject: z.string(),
  created_at: z.string(),
  scheduled_at: z.string().nullable(),
  last_event: z.string(),
  queued_reason: z
    .enum(QUEUED_REASONS)
    .nullable()
    .describe(
      "Why a queued email waits: the sending domain's new domain limit or warm-up, the plan's daily or monthly quota, or sending capacity. Null when it isn't waiting.",
    ),
  sends_after: z
    .string()
    .nullable()
    .describe(
      "The earliest a waiting email goes out (ISO 8601). Null when no time is known, as for capacity and the warm-up.",
    ),
});

export const listEmailsResponseSchema = z
  .object({ object: z.literal("list"), data: z.array(emailListItemSchema), has_more: z.boolean() })
  .openapi("ListEmailsResponse");

export const getEmailResponseSchema = emailListItemSchema
  .extend({
    object: z.literal("email"),
    html: z.string().nullable(),
    text: z.string().nullable(),
    // RFC 5322 Message-ID ('<id@host>'); a placeholder until the send records
    // the provider message id.
    message_id: z.string(),
    // Best-practice score (0-10, one decimal); null when no insights row
    // exists (emails sent before the feature landed, or never sent).
    score: z.number().nullable(),
  })
  .openapi("GetEmailResponse");

/**
 * Received mail (Resend's emails.receiving surface). Every string in it came
 * from whoever sent the message; addresses are bare, cleaned of controls.
 */
const inboundAttachmentSchema = z.object({
  id: z.uuid(),
  filename: z.string().nullable(),
  content_type: z.string(),
  content_id: z.string().nullable(),
  content_disposition: z.string().nullable(),
  size: z.number().int(),
});

const receivedEmailListItemSchema = z.object({
  id: z.uuid(),
  to: z.array(z.string()),
  from: z
    .string()
    .describe("Bare address from the From header; the display name is in headers.from"),
  created_at: z.string(),
  subject: z.string(),
  bcc: z.array(z.string()),
  cc: z.array(z.string()),
  reply_to: z.array(z.string()),
  received_for: z
    .array(z.string())
    .describe("The team's envelope recipients: the addresses the message was delivered to here"),
  message_id: z.string(),
  attachments: z.array(inboundAttachmentSchema),
});

const screeningVerdictSchema = z.enum(SCREENING_VERDICTS);
const senderTrustSchema = z.enum(SENDER_TRUSTS);
const spamVerdictSchema = z.enum(["pass", "gray", "fail"]);
const virusVerdictSchema = z.enum(["pass", "fail", "processing_failed"]);

/** MillionSend's keys on a received email: Resend's fields are untouched, these come after them. */
const receivedExtensionFields = {
  inbox_id: z
    .uuid()
    .nullable()
    .describe(
      "MillionSend extension: the inbox this read is about (an inbox-scoped key's own, the inbox_id filter's, else the oldest inbox the email reached); null for mail no inbox took",
    ),
  thread_id: z.uuid().nullable().describe("MillionSend extension: that inbox's thread"),
  inboxes: z
    .array(z.object({ inbox_id: z.uuid(), thread_id: z.uuid(), verdict: screeningVerdictSchema }))
    .optional()
    .describe(
      "MillionSend extension, full access keys only: every inbox the email reached and its screening verdict there",
    ),
  spam_verdict: spamVerdictSchema
    .nullable()
    .describe(
      "MillionSend extension: the local spam score's verdict; null for mail from before it existed",
    ),
  virus_verdict: virusVerdictSchema
    .nullable()
    .describe(
      "MillionSend extension: clamd's verdict (fail blocks every download for good); null means not scanned (no virus scanner configured), so treat its attachments as unscanned",
    ),
  read: z
    .boolean()
    .optional()
    .describe("MillionSend extension, with an inbox in context: whether that inbox marked it read"),
};

const receivedListItemExtensions = receivedEmailListItemSchema.extend({
  ...receivedExtensionFields,
  screening: z
    .object({ verdict: screeningVerdictSchema, sender_trust: senderTrustSchema })
    .describe("MillionSend extension: the screening verdict and the sender's trust tier"),
  extracted: z
    .object({ kinds: z.array(z.enum(["code", "link"])) })
    .describe(
      "MillionSend extension: whether a verification code or sign-in link was found; the values come with GET of one email",
    ),
});

export const listReceivedEmailsResponseSchema = z
  .object({
    object: z.literal("list"),
    has_more: z.boolean(),
    data: z.array(receivedListItemExtensions),
    held: z
      .array(
        z.object({
          id: z.uuid(),
          inbox_id: z.uuid().nullable(),
          reason: z.enum(["pending", "quarantined"]),
          quarantine_reason: z.enum(QUARANTINE_REASONS).nullable(),
          created_at: z.string(),
        }),
      )
      .optional()
      .describe(
        "MillionSend extension, with wait only: matching mail that arrived but is held (being screened or quarantined), ids and why only",
      ),
  })
  .openapi("ListReceivedEmailsResponse");

export const getReceivedEmailQuerySchema = z.object({
  html_format: z
    .enum(["data_uri", "cid"])
    .optional()
    .describe(
      "data_uri (default) inlines images the HTML references by cid: as data: URIs; cid leaves the cid: references, the parts being in attachments",
    ),
});

export const warningSchema = z
  .enum(INBOX_WARNINGS)
  .nullable()
  .describe(
    "Why a people's inbox delivered this flagged message with a warning instead of holding it: phishing, credential_lure (asks for a password, code or card on a page the sender doesn't own), image_lure (an image shows a login or payment form), payment_request, hidden_text, scam or malware. Null otherwise",
  );

export const extractedTruncatedSchema = z
  .boolean()
  .describe(
    "true when extracted_text is not the whole reply: the email was longer than what is kept of it. The original message keeps everything",
  );

export const getReceivedEmailResponseSchema = receivedEmailListItemSchema
  .extend({
    ...receivedExtensionFields,
    screening: z
      .object({
        verdict: screeningVerdictSchema,
        sender_trust: senderTrustSchema,
        quarantine_reason: z.enum(QUARANTINE_REASONS).nullable(),
        reasons: z.array(z.string()),
        injection_score: z.number().int().nullable(),
        phishing_score: z.number().int().nullable(),
        hidden_text_removed: z.boolean(),
        warning: warningSchema,
      })
      .describe(
        "MillionSend extension: the screening verdict, the sender's trust tier, why it was held, the inbound judge's reasons and scores (0-100), whether hidden text was removed from what agents read, and why a people's inbox delivered a flagged message with a warning",
      ),
    spam_score: z
      .number()
      .int()
      .nullable()
      .describe("MillionSend extension: the local spam score, 0-100"),
    virus_signature: z
      .string()
      .nullable()
      .describe("MillionSend extension: clamd's signature name when it failed"),
    extracted_text: z
      .string()
      .nullable()
      .describe(
        `MillionSend extension: what a person sees of the reply, as text with light markdown: hidden text, invisible characters, quoted history and signature taken out, up to ${EXTRACTED_TEXT_MAX_CHARS.toLocaleString("en-US")} characters (extracted.truncated says it was cut). null once the content retention removed it`,
      ),
    extracted: z
      .object({
        kinds: z.array(z.enum(["code", "link"])),
        code: z.string().nullable(),
        link: z.string().nullable(),
        link_domain_matches_sender: z.boolean().nullable(),
        ambiguous: z.boolean(),
        truncated: extractedTruncatedSchema,
      })
      .describe(
        "MillionSend extension: the verification code or sign-in link, served only from delivered mail of a sender that did not fail authentication, in an inbox that extracts codes. Links are never fetched.",
      ),
    object: z.literal("email"),
    html: z.string().nullable(),
    html_format: z.enum(["data_uri", "cid"]),
    text: z.string().nullable(),
    headers: z
      .record(z.string(), z.string())
      .nullable()
      .describe(
        "Top-level headers, lowercase names; a repeated header's values joined by newlines",
      ),
    authentication: z
      .object({ spf: z.string(), dkim: z.string(), dmarc: z.string() })
      .describe("pass, fail, gray, processing_failed or unknown, checked when the message arrived"),
    raw: z
      .object({ download_url: z.string(), expires_at: z.string() })
      .nullable()
      .describe(
        "The original RFC 822 message: a signed link valid for one hour that needs no API key. null once the content retention period removed the message.",
      ),
  })
  .openapi("GetReceivedEmailResponse");

export const deleteReceivedEmailResponseSchema = z
  .object({ object: z.literal("email"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("DeleteReceivedEmailResponse");

const receivedAttachmentDataSchema = z.object({
  id: z.uuid(),
  filename: z.string().optional(),
  size: z.number().int(),
  content_type: z.string(),
  content_disposition: z.enum(["inline", "attachment"]),
  content_id: z.string().optional(),
  download_url: z
    .string()
    .describe("Signed link to the file's bytes, valid for one hour; it needs no API key"),
  expires_at: z.string(),
});

export const listReceivedAttachmentsResponseSchema = z
  .object({
    object: z.literal("list"),
    has_more: z.boolean(),
    data: z.array(receivedAttachmentDataSchema),
  })
  .openapi("ListReceivedAttachmentsResponse");

export const getReceivedAttachmentResponseSchema = receivedAttachmentDataSchema
  .extend({ object: z.literal("attachment") })
  .openapi("GetReceivedAttachmentResponse");

const scoreBandEnum = z.enum(["excellent", "good", "needs_attention", "at_risk"]);

// GET /emails/{id}/insights: the pre-send best-practice report computed when
// the email was sent. Check ids, severities, statuses and bands are the frozen
// wire enums from @millionsend/core CHECKS.
export const emailInsightsResponseSchema = z
  .object({
    object: z.literal("email_insights"),
    email_id: z.uuid(),
    score: z.number().describe("Best-practice score, 0-10, one decimal"),
    score_version: z.number().int(),
    band: scoreBandEnum,
    marketing: z.boolean(),
    html_size_bytes: z.number().int().nullable(),
    computed_at: z.string(),
    checks: z.array(
      z.object({
        id: z.string().describe("Check id from the @millionsend/core check catalog"),
        severity: z.enum(["critical", "major", "minor", "info"]),
        status: z.enum(["pass", "fail", "passed_by_design", "not_applicable", "unknown"]),
        penalty: z.number().describe("Points deducted from the score; 0 unless status is fail"),
        detail: z.record(z.string(), z.unknown()).optional(),
      }),
    ),
  })
  .openapi("EmailInsightsResponse");

// GET /deliverability: the account score over the trailing 30 days. Scores
// are 0-10 with one decimal; null means not enough data to compute.
export const deliverabilityResponseSchema = z
  .object({
    object: z.literal("deliverability"),
    score: z.number().nullable(),
    band: scoreBandEnum.nullable(),
    content_score: z.number().nullable(),
    outcome_score: z.number().nullable(),
    complaint_rate: z.number(),
    hard_bounce_rate: z.number(),
    emails_sent: z.number().int(),
    scored_recipients: z.number().int(),
    window_days: z.number().int(),
    insufficient_outcome_data: z.boolean(),
    guardrail_status: z.enum(["ok", "warning", "paused"]),
    score_version: z.number().int(),
  })
  .openapi("DeliverabilityResponse");

/**
 * GET /usage (MillionSend extension): the plan and quota picture a client
 * needs before bulk work. Plan and limits are null off Cloud, where no plan
 * applies.
 */
export const usageResponseSchema = z
  .object({
    object: z.literal("usage"),
    cloud: z.boolean().describe("True on MillionSend Cloud, where plan limits apply"),
    plan: z
      .enum(["free", "starter", "pro", "scale"])
      .nullable()
      .describe("Effective plan; null self-hosted or on the instance's own (system) team"),
    limits: z.object({
      emails_per_day: z
        .number()
        .int()
        .nullable()
        .describe(
          "Daily cap (UTC day) on Free and Starter; null on monthly plans and self-hosted. On Free, every Free team created by the same person shares it",
        ),
      emails_per_month: z
        .number()
        .int()
        .nullable()
        .describe(
          "Emails included per billing period on Pro and Scale; null on daily plans and self-hosted",
        ),
      domains: z.number().int().nullable().describe("null = unlimited or self-hosted"),
      contacts: z
        .number()
        .int()
        .nullable()
        .describe("Contacts the team may hold; null = unlimited or self-hosted"),
      inboxes: z
        .number()
        .int()
        .nullable()
        .describe("Inboxes the team may hold at once; null = unlimited or self-hosted"),
    }),
    today: z.object({
      emails_sent: z
        .number()
        .int()
        .describe(
          "Emails accepted so far this UTC day; on Free, by every Free team created by the same person",
        ),
      resets_at: z.string().describe("Next UTC midnight, when the daily counter resets"),
    }),
    period: z
      .object({
        emails_sent: z.number().int().describe("Emails accepted so far this billing period"),
        included: z.number().int().describe("Emails the plan includes per period"),
        overage_enabled: z
          .boolean()
          .describe("Whether sends past `included` bill overage instead of being refused"),
        overage_usd_per_1k: z.number().describe("Overage price per 1,000 emails, in USD"),
        starts_at: z.string().describe("Billing period start"),
        ends_at: z.string().describe("Billing period end, when the counter resets"),
      })
      .nullable()
      .describe("Billing-period usage on monthly plans; null on daily plans and self-hosted"),
    team: z.object({ id: z.uuid(), name: z.string() }),
    app_url: z
      .string()
      .nullable()
      .describe("Dashboard origin, for building links; null when unset"),
  })
  .openapi("UsageResponse");

// Order-neutral: lists that don't run newest first share these fields too.
export const AFTER_CURSOR_DESCRIPTION =
  "Cursor: id of the last item of the current page; returns the next page. Must be an id this list returned; there is no sentinel value.";
export const BEFORE_CURSOR_DESCRIPTION =
  "Cursor: id of the first item of the current page; returns the previous page; same rule as after.";

/**
 * Resend SDK pagination (buildPaginationQuery): ?limit=&after= / ?before=,
 * limit 1-100 (default 20), cursors are item ids, after and before are
 * mutually exclusive.
 */
const listQueryFields = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Page size, 1-100 (default 20)"),
  after: z.uuid().optional().describe(AFTER_CURSOR_DESCRIPTION),
  before: z.uuid().optional().describe(BEFORE_CURSOR_DESCRIPTION),
});
const oneCursor = <T extends z.ZodObject>(fields: T) =>
  fields.refine((q) => !(q.after && q.before), {
    message: "after and before cannot be used together",
  });
export const listQuerySchema = oneCursor(listQueryFields);

const booleanQuery = z.enum(["true", "false"]);

export const listReceivedEmailsQuerySchema = oneCursor(
  listQueryFields.extend({
    wait: z.coerce
      .number()
      .int()
      .min(0)
      .max(LONG_POLL_MAX_SECONDS)
      .optional()
      .describe(
        `MillionSend extension: hold the request up to this many seconds (0-${LONG_POLL_MAX_SECONDS}) until matching mail newer than the cursor arrives; an empty list with 200 when none did`,
      ),
    since: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        "MillionSend extension: only mail received after this instant; with wait and no cursor it defaults to one minute before the request",
      ),
    inbox_id: z
      .uuid()
      .optional()
      .describe("MillionSend extension: only mail delivered into this inbox"),
    to: z
      .string()
      .max(320)
      .optional()
      .describe("MillionSend extension: only mail with this address in received_for"),
    from: z
      .string()
      .max(320)
      .optional()
      .describe(
        "MillionSend extension: a sender address, or a domain matching itself and its subdomains",
      ),
    subject_contains: z
      .string()
      .max(200)
      .optional()
      .describe("MillionSend extension: case-insensitive subject substring"),
    unread: booleanQuery
      .optional()
      .describe(
        "MillionSend extension, with an inbox in context (inbox_id, or an inbox-scoped key): read state in that inbox",
      ),
    include_quarantined: booleanQuery
      .optional()
      .describe(
        "MillionSend extension, full access keys only: list held mail too, flagged by screening",
      ),
    quarantined: booleanQuery
      .optional()
      .describe("MillionSend extension, full access keys only: list held mail only"),
  }),
);

export const CONTACT_INCLUDES = ["properties", "topics"] as const;
export type ContactInclude = (typeof CONTACT_INCLUDES)[number];
const isContactInclude = (v: string): v is ContactInclude =>
  (CONTACT_INCLUDES as readonly string[]).includes(v);
/** `include=properties,topics` → the facets to attach; empty when absent (the schema rejects unknown names). */
export function parseContactInclude(raw: string | undefined): Set<ContactInclude> {
  const out = new Set<ContactInclude>();
  for (const part of (raw ?? "").split(",")) {
    const name = part.trim();
    if (isContactInclude(name)) out.add(name);
  }
  return out;
}
const contactIncludeQuery = z
  .string()
  .optional()
  .refine((v) => v === undefined || v.split(",").every((p) => isContactInclude(p.trim())), {
    message: "include accepts properties and topics, comma-separated",
  })
  .describe(
    "MillionSend extension: comma-separated facets attached to every item — `properties` (the {type, value} map GET /contacts/{id} returns) and `topics` (the rows GET /contacts/{id}/topics returns). Omitted, each item has the Resend shape.",
  );
export const listContactsQuerySchema = oneCursor(
  listQueryFields.extend({ include: contactIncludeQuery }),
);

export type ListQuery = z.infer<typeof listQuerySchema>;

export const errorSchema = z
  .object({
    statusCode: z.number(),
    name: z.string(),
    message: z.string(),
  })
  .openapi("ErrorResponse");

/**
 * Contacts are team-global (one row per (team, lower(email))); the resend SDK
 * (v6+) reaches this surface through the top-level /contacts paths.
 */

const subscriptionEnum = z.enum(["opt_in", "opt_out"]);

// Kept as unknown values so the handler can coerce scalars to strings and
// reject nested objects/arrays (and over-long values) with a precise 422.
// An empty key is refused here: nothing could ever address it.
const contactPropertiesInputSchema = z
  .record(z.string().min(1).max(CONTACT_PROPERTY_KEY_MAX_LENGTH), z.unknown())
  .refine((map) => Object.keys(map).length <= CONTACT_PROPERTY_MAX_KEYS, {
    message: `at most ${CONTACT_PROPERTY_MAX_KEYS} properties`,
  });

export const createContactRequestSchema = z
  .object({
    // Bare addr-spec only — a contact record is an address, not a mailbox
    // with display name.
    email: z.email().describe("Bare email address (no display name); unique per team"),
    first_name: z.string().optional().describe("First name"),
    last_name: z.string().optional().describe("Last name"),
    unsubscribed: z.boolean().optional().describe("Global opt-out from all marketing sends"),
    properties: contactPropertiesInputSchema
      .optional()
      .describe("Flat map of custom properties (string or number values)"),
    // Initial associations, written in the same transaction as the contact.
    segments: z
      .array(z.object({ id: z.uuid() }))
      .optional()
      .describe("Segments to add the contact to on creation"),
    topics: z
      .array(z.object({ id: z.uuid(), subscription: subscriptionEnum }))
      .optional()
      .describe("Initial per-topic subscription choices"),
  })
  .openapi("CreateContactRequest");

export type CreateContactRequest = z.infer<typeof createContactRequestSchema>;

export const updateContactRequestSchema = z
  .object({
    first_name: z.string().nullable().optional().describe("First name; null clears it"),
    last_name: z.string().nullable().optional().describe("Last name; null clears it"),
    unsubscribed: z.boolean().optional().describe("Global opt-out from all marketing sends"),
    properties: contactPropertiesInputSchema
      .optional()
      .describe("Custom properties to set (merged); null removes a key"),
  })
  .openapi("UpdateContactRequest");

export const contactIdResponseSchema = z
  .object({ object: z.literal("contact"), id: z.uuid() })
  .openapi("ContactIdResponse");

const contactSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  created_at: z.string(),
  unsubscribed: z.boolean(),
});

// The SDK's GetContactResponseSuccess types each property as a {type, value}
// wrapper (ContactPropertyValue): number for keys registered as 'number' in
// the team's property definitions, string otherwise. 'date' (the stored text)
// is a MillionSend extension, served only for keys registered as 'date'.
const contactPropertyValueSchema = z.union([
  z.object({ type: z.literal("string"), value: z.string() }),
  z.object({ type: z.literal("number"), value: z.number() }),
  z.object({ type: z.literal("date"), value: z.string() }),
]);

export const getContactResponseSchema = contactSchema
  .extend({
    object: z.literal("contact"),
    properties: z.record(z.string(), contactPropertyValueSchema),
  })
  .openapi("GetContactResponse");

export const contactTopicRowSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  subscription: subscriptionEnum.describe(
    "Effective choice: the contact's explicit one, else the topic's default",
  ),
  explicit: z
    .boolean()
    .describe("True when the contact or the API chose this; false when it is the topic's default"),
  visibility: z
    .enum(["public", "private"])
    .describe("The hosted preference page lists public topics only"),
});

/** A list item, plus the facets `include=` asked for. */
const contactWithFacetsSchema = contactSchema.extend({
  properties: z
    .record(z.string(), contactPropertyValueSchema)
    .optional()
    .describe("Present with include=properties"),
  topics: z.array(contactTopicRowSchema).optional().describe("Present with include=topics"),
});

export const listContactsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(contactWithFacetsSchema),
    has_more: z.boolean(),
  })
  .openapi("ListContactsResponse");

export const removeContactResponseSchema = z
  .object({ object: z.literal("contact"), contact: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveContactResponse");

/** Bulk deletion; Resend deletes contacts one at a time. Same shape as the suppressions batch remove. */
export const batchRemoveContactsRequestSchema = z
  .object({
    ids: z
      .array(z.uuid())
      .min(1)
      .max(1000)
      .optional()
      .describe("Contact ids to delete, up to 1000"),
    emails: z
      .array(z.email())
      .min(1)
      .max(1000)
      .optional()
      .describe("Contact email addresses to delete, up to 1000; matched case-insensitively"),
    erase: z
      .boolean()
      .optional()
      .describe(
        "Also erase each address from email history, event payloads and API logs (GDPR/LGPD); by default the send log is kept",
      ),
  })
  .refine((v) => (v.ids === undefined) !== (v.emails === undefined), {
    message: "provide exactly one of ids or emails",
  })
  .openapi("BatchRemoveContactsRequest");

export const batchRemoveContactsResponseSchema = z
  .object({ data: z.array(removeContactResponseSchema) })
  .openapi("BatchRemoveContactsResponse");

const contactRefSchema = z
  .object({ id: z.uuid().optional(), email: z.email().optional() })
  .refine((v) => (v.id === undefined) !== (v.email === undefined), {
    message: "each entry needs exactly one of id or email",
  });
export const batchGetContactsRequestSchema = z
  .object({
    contacts: z
      .array(contactRefSchema)
      .min(1)
      .max(1000)
      .describe("Up to 1000 contacts, each by id or by email address (matched case-insensitively)"),
    include: z
      .array(z.enum(CONTACT_INCLUDES))
      .optional()
      .describe("Facets to attach to every contact returned: properties and/or topics"),
  })
  .openapi("BatchGetContactsRequest");
export const batchGetContactsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z
      .array(contactWithFacetsSchema.extend({ object: z.literal("contact") }))
      .describe("The contacts found, in request order"),
    missing: z
      .array(
        z.object({
          index: z.number().int().describe("Position in the request's contacts array"),
          id: z.uuid().optional(),
          email: z.string().optional(),
        }),
      )
      .describe("Request entries that matched no contact of the team"),
  })
  .openapi("BatchGetContactsResponse");

// contacts.segments.add/remove (SDK AddContactSegmentResponseSuccess /
// RemoveContactSegmentResponseSuccess): id is the contact, audienceId the
// segment (audiences are a pure alias of segments in resend v6).
export const addContactSegmentResponseSchema = z
  .object({ id: z.uuid() })
  .openapi("AddContactSegmentResponse");

export const removeContactSegmentResponseSchema = z
  .object({ id: z.uuid(), audienceId: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveContactSegmentResponse");

/**
 * POST /contacts/batch (MillionSend extension; Resend imports contacts only
 * via CSV). Items are untyped here for the same reason as BatchEmailRequest:
 * the handler validates each against CreateContactRequest itself so the
 * x-batch-validation header can decide between failing the whole batch
 * (strict) and per-index errors (permissive).
 */
export const batchContactsRequestSchema = z
  .array(z.unknown().describe("A CreateContactRequest item"))
  .min(1)
  .max(1000)
  .describe("1-1000 CreateContactRequest items")
  .openapi("BatchContactsRequest");

export const batchContactsQuerySchema = z.object({
  on_conflict: z
    .enum(["error", "skip", "upsert"])
    .default("error")
    .describe(
      "What to do with an item whose email (case-insensitive) already belongs to a contact: " +
        "`error` fails the item, `skip` leaves the contact untouched and reports its id, " +
        "`upsert` merges the item into it. Also decides how an email repeated inside the batch " +
        "is handled: `error` fails the later occurrence, `skip` keeps the first, `upsert` " +
        "collapses them into one write (later scalar fields win, associations are unioned).",
    ),
});

export const batchContactsHeadersSchema = z.object({
  "x-batch-validation": z
    .preprocess(
      (v) => (typeof v === "string" ? v.toLowerCase() : v),
      z.enum(["strict", "permissive"]).optional(),
    )
    .describe(
      "`strict` (default): any invalid item rejects the whole batch with that item's status " +
        "and a `contacts.{index}: ` message prefix, writing nothing. `permissive`: invalid " +
        "items are listed in `errors` and the valid subset is written.",
    ),
});

export const batchContactsResponseSchema = z
  .object({
    data: z
      .array(
        z.object({
          object: z.literal("contact"),
          index: z.number().int().describe("Position of the item in the request array"),
          id: z.uuid().describe("The contact's id (the existing one for skipped/updated)"),
          status: z.enum(["created", "updated", "skipped"]),
        }),
      )
      .describe("One entry per successful item, in request order"),
    counts: z
      .object({
        created: z.number().int(),
        updated: z.number().int(),
        skipped: z.number().int(),
        failed: z.number().int(),
      })
      .describe("Per-status totals over the request items; they sum to the request length"),
    errors: z
      .array(
        z.object({
          index: z.number().int(),
          statusCode: z.number().int(),
          name: z.string(),
          message: z.string(),
        }),
      )
      .optional()
      .describe(
        "Permissive mode only: the failed items by request index, each with the statusCode and " +
          "name strict mode would answer for it",
      ),
  })
  .openapi("BatchContactsResponse");

/**
 * Contact properties (/contact-properties): typed definitions layered over
 * the free-form contacts.properties map. Wire entity is ApiContactProperty:
 * snake_case, fallback_value typed per `type`.
 */

const contactPropertyTypeSchema = z
  .enum(CONTACT_PROPERTY_TYPES)
  .describe(
    "string or number, as on Resend, or date (MillionSend extension): an ISO 8601 date or date-time, or Unix time in seconds or milliseconds from 2000 to 2100",
  );

// fallback_value is cross-validated against `type` in the handler (a number
// property only accepts values that parse to a finite number, a date one
// only values that read as a date).
export const createContactPropertyRequestSchema = z
  .object({
    key: z.string().trim().min(1).max(CONTACT_PROPERTY_KEY_MAX_LENGTH),
    type: contactPropertyTypeSchema,
    fallback_value: z
      .union([z.string().max(CONTACT_PROPERTY_VALUE_MAX_LENGTH), z.number()])
      .nullable()
      .optional(),
  })
  .openapi("CreateContactPropertyRequest");

// Only fallback_value is updatable — the SDK never sends key/type on update.
export const updateContactPropertyRequestSchema = z
  .object({
    fallback_value: z
      .union([z.string().max(CONTACT_PROPERTY_VALUE_MAX_LENGTH), z.number()])
      .nullable()
      .optional(),
  })
  .openapi("UpdateContactPropertyRequest");

const contactPropertyWireSchema = z.object({
  id: z.uuid(),
  created_at: z.string(),
  key: z.string(),
  type: contactPropertyTypeSchema,
  fallback_value: z.union([z.string(), z.number()]).nullable(),
});

export const contactPropertyIdResponseSchema = z
  .object({ object: z.literal("contact_property"), id: z.uuid() })
  .openapi("ContactPropertyIdResponse");

export const getContactPropertyResponseSchema = contactPropertyWireSchema
  .extend({ object: z.literal("contact_property") })
  .openapi("GetContactPropertyResponse");

export const listContactPropertiesResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(contactPropertyWireSchema),
    has_more: z.boolean(),
  })
  .openapi("ListContactPropertiesResponse");

export const removeContactPropertyResponseSchema = z
  .object({ object: z.literal("contact_property"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveContactPropertyResponse");

/**
 * Broadcasts. Targeting is an optional segment_id and/or topic_id; neither
 * set means every contact of the team.
 */

const replyToList = recipientList;

export const createBroadcastRequestSchema = z
  .object({
    name: z.string().optional().describe("Internal name shown in the dashboard"),
    segment_id: z
      .uuid()
      .optional()
      .describe("Segment to send to; omitted means every contact of the team"),
    from: fromAddress.describe(
      'Sender, "Name <user@domain>"; the domain must be one of the team\'s own verified domains when the broadcast is sent: sending from an address on the shared inbox domain answers 403',
    ),
    subject: z
      .string()
      .min(1)
      .max(MAX_SUBJECT_LENGTH)
      .describe("Subject line; supports {{{FIRST_NAME|there}}} merge fields"),
    html: z
      .string()
      .optional()
      .describe("HTML body; include {{{UNSUBSCRIBE_URL}}} for the opt-out link"),
    text: z.string().optional().describe("Plain-text body; at least one of html/text is required"),
    reply_to: replyToList.optional().describe("Reply-To address or list"),
    preview_text: z.string().optional().describe("Inbox preview (preheader) text"),
    topic_id: z
      .uuid()
      .nullable()
      .optional()
      .describe("Topic id; only contacts subscribed to it receive the broadcast"),
    send: z
      .boolean()
      .optional()
      .describe("true sends (or schedules) immediately instead of saving a draft"),
    scheduled_at: scheduledAtSchema
      .optional()
      .describe(
        'Deliver later (requires send: true): ISO 8601 with offset or relative like "in 1 hour"',
      ),
  })
  .refine((v) => v.html !== undefined || v.text !== undefined, {
    message: "Either html or text must be provided",
  })
  // Mirrors the SDK's type-level constraint: a schedule only makes sense on a
  // create that also sends.
  .refine((v) => v.scheduled_at === undefined || v.send === true, {
    message: "scheduled_at requires send: true",
  })
  .openapi("CreateBroadcastRequest");

export const updateBroadcastRequestSchema = z
  .object({
    name: z.string().optional(),
    segment_id: z.uuid().optional(),
    from: fromAddress.optional(),
    subject: z.string().min(1).max(MAX_SUBJECT_LENGTH).optional(),
    html: z.string().optional(),
    text: z.string().optional(),
    reply_to: replyToList.optional(),
    preview_text: z.string().optional(),
    topic_id: z.uuid().nullable().optional(),
  })
  .openapi("UpdateBroadcastRequest");

export const sendBroadcastRequestSchema = z
  .object({
    scheduled_at: scheduledAtSchema
      .optional()
      .describe(
        'Deliver later: ISO 8601 with offset or relative like "in 1 hour"; omitted sends now',
      ),
  })
  .openapi("SendBroadcastRequest");

export const broadcastIdResponseSchema = z.object({ id: z.uuid() }).openapi("BroadcastIdResponse");

/**
 * A send's answer. A large audience is paced over days: finishes_at is the
 * estimated instant the last email goes out (null when the estimate is not
 * available), and warning says why it takes more than one wave.
 */
export const sendBroadcastResponseSchema = z
  .object({
    id: z.uuid(),
    finishes_at: z
      .string()
      .nullable()
      .optional()
      .describe("When the last email is expected to go out (ISO 8601); null when unknown"),
    estimated: z
      .literal(true)
      .optional()
      .describe("finishes_at is an estimate that moves as other sends come in"),
    warning: z
      .object({
        code: z
          .enum(["paced", "queued_behind", "warming_up", "new_domain_limit"])
          .describe(
            "paced: more than the capacity available now. queued_behind: other sends go first. warming_up: the sender domain's warm-up spreads the send over days, most active contacts first, or holds it while paused. new_domain_limit: the sender domain's new domain limit spreads the send over days.",
          ),
        days: z
          .number()
          .int()
          .describe("Days the send spans; 0 while the domain's warm-up is paused"),
        message: z.string(),
      })
      .optional(),
  })
  .openapi("SendBroadcastResponse");

const broadcastListItemSchema = z.object({
  id: z.uuid(),
  name: z.string().nullable(),
  segment_id: z.uuid().nullable(),
  status: z.string(),
  created_at: z.string(),
  scheduled_at: z.string().nullable(),
  sent_at: z.string().nullable(),
  sent_count: z
    .number()
    .int()
    .nullable()
    .describe(
      "Emails handed off so far; null before the send starts and once its emails have left the retention window",
    ),
  finishes_at: z
    .string()
    .nullable()
    .describe(
      "Estimated instant the last email goes out, while the broadcast is going out; else null",
    ),
});

export const listBroadcastsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(broadcastListItemSchema),
    has_more: z.boolean(),
  })
  .openapi("ListBroadcastsResponse");

export const getBroadcastResponseSchema = broadcastListItemSchema
  .extend({
    object: z.literal("broadcast"),
    from: z.string(),
    subject: z.string(),
    reply_to: z.array(z.string()).nullable(),
    preview_text: z.string().nullable(),
    topic_id: z.uuid().nullable(),
    html: z.string().nullable(),
    text: z.string().nullable(),
  })
  .openapi("GetBroadcastResponse");

export const removeBroadcastResponseSchema = z
  .object({ object: z.literal("broadcast"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveBroadcastResponse");

export const cancelBroadcastResponseSchema = z
  .object({
    object: z.literal("broadcast"),
    id: z.uuid(),
    canceled_remaining: z
      .number()
      .int()
      .describe("Emails stopped before going out; the ones already sent are not recalled"),
  })
  .openapi("CancelBroadcastResponse");

/**
 * Segments (MillionSend extension, docs/resend-compatibility.md). A segment
 * is a saved filter over the team's contacts. The filter's field/operator
 * semantics are validated by @millionsend/core's `segmentFilterSchema` in the
 * handler (422 on a bad shape); this schema only pins the wire structure for
 * OpenAPI and basic type checks.
 */
const segmentFilterInputSchema = z
  .object({
    match: z.enum(["all", "any"]),
    conditions: z
      .array(
        z.object({
          field: z.string(),
          op: z.string(),
          // Present but nullable; presence ops (is_set/is_not_set) send null.
          value: z.string().max(SEGMENT_FILTER_VALUE_MAX_LENGTH).nullable(),
        }),
      )
      .max(SEGMENT_FILTER_MAX_CONDITIONS),
  })
  .openapi("SegmentFilter");

export const createSegmentRequestSchema = z
  .object({
    name: z.string().min(1),
    // Omitted = manual segment: membership comes only from segment_members
    // rows (contacts.segments.add / contacts.create segments).
    filter: segmentFilterInputSchema.optional(),
  })
  .openapi("CreateSegmentRequest");

export const updateSegmentRequestSchema = z
  .object({
    name: z.string().min(1).optional(),
    // null clears the filter, turning the segment manual-membership-only.
    filter: segmentFilterInputSchema.nullable().optional(),
  })
  .openapi("UpdateSegmentRequest");

const segmentBaseSchema = z.object({
  object: z.literal("segment"),
  id: z.uuid(),
  name: z.string(),
  // Null = manual-membership-only segment (no saved filter).
  filter: segmentFilterInputSchema.nullable(),
  created_at: z.string(),
});

export const segmentResponseSchema = segmentBaseSchema.openapi("SegmentResponse");

// GET carries the live count of matching contacts (the translator's live-count
// consumer); list omits it to stay one query per page.
export const getSegmentResponseSchema = segmentBaseSchema
  .extend({ contact_count: z.number() })
  .openapi("GetSegmentResponse");

export const listSegmentsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(segmentBaseSchema),
    has_more: z.boolean(),
  })
  .openapi("ListSegmentsResponse");

export const removeSegmentResponseSchema = z
  .object({ object: z.literal("segment"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveSegmentResponse");

/**
 * Topics. Wire-compatible with the resend SDK's `topics` and
 * `contacts.topics` surfaces: default_subscription is 'opt_in'/'opt_out'
 * (opt_in = subscribed unless the contact opts out) and is fixed at creation.
 * `visibility` is a superset field absent from the SDK's types: private
 * topics show on the unsubscribe page only via their own topic link, public
 * topics always show there.
 */

const topicVisibilityEnum = z.enum(["private", "public"]);

export const createTopicRequestSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    default_subscription: subscriptionEnum,
    visibility: topicVisibilityEnum.optional(),
  })
  .openapi("CreateTopicRequest");

export const topicIdResponseSchema = z.object({ id: z.uuid() }).openapi("TopicIdResponse");

// PATCH /topics/{id}: the SDK posts its whole payload, leaking `id` into the
// body — non-strict parsing drops it. default_subscription is immutable and
// absent from the SDK's update surface, so it is not accepted here either
// (an unknown key, silently dropped).
export const updateTopicRequestSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().optional(),
    visibility: topicVisibilityEnum.optional(),
  })
  .openapi("UpdateTopicRequest");

const topicSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().optional(),
  default_subscription: subscriptionEnum,
  visibility: topicVisibilityEnum,
  created_at: z.string(),
});

export const topicResponseSchema = topicSchema.openapi("TopicResponse");

// The SDK's ListTopicsResponseSuccess types a bare { data: Topic[] };
// object/has_more ride along additively so every list shares one envelope
// (topics are never paginated — has_more is always false).
export const listTopicsResponseSchema = z
  .object({ object: z.literal("list"), data: z.array(topicSchema), has_more: z.literal(false) })
  .openapi("ListTopicsResponse");

export const removeTopicResponseSchema = z
  .object({ id: z.uuid(), object: z.literal("topic"), deleted: z.literal(true) })
  .openapi("RemoveTopicResponse");

/**
 * Domains — wire-compatible with the resend SDK's domains surface.
 * `custom_return_path` is the MAIL FROM subdomain (Resend's name for it).
 */

// Lowercase registrable hostname / single DNS label. Mirrors
// apps/web/src/server/routers/domains.ts — restated because that module is
// app-private; SES identities are registered exactly as typed, so uppercase
// is rejected instead of normalized.
const HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const CLICK_TRACKING_DESC =
  "Rewrite links to redirect through the tracking subdomain and record email.clicked events. Off by default.";
const OPEN_TRACKING_DESC =
  "Inject a tracking pixel served from the tracking subdomain and record email.opened events. Off by default.";
const TRACKING_SUBDOMAIN_DESC =
  'DNS label of the branded tracking host, e.g. "links" for links.<domain>. Setting it adds a Tracking CNAME to records[]; links are tracked through it once that CNAME resolves. Required on MillionSend Cloud to turn tracking on.';

const capabilityStatusSchema = z.enum(["enabled", "disabled"]);

const domainCapabilitiesRequestSchema = z
  .object({
    sending: capabilityStatusSchema
      .optional()
      .describe(
        "Only enabled is accepted: a domain of your own can't be receive-only, so disabled is a 422.",
      ),
    receiving: capabilityStatusSchema
      .optional()
      .describe(
        "Inbound mail for every address at the domain (a catch-all), readable at /emails/receiving and announced by the email.received webhook. Enabling needs a verified domain on an instance that receives mail, and adds a Receiving MX record to records[]. A domain that already has mailboxes is best received on a subdomain (inbound.example.com): the Receiving MX would take their mail.",
      ),
  })
  .describe("Resend's domain capabilities; omitted fields keep their value.");

/**
 * Built per deployment so `region` lists only what it serves (the default
 * first): SES configuration sets, SNS topics and tenants are all regional, so
 * an identity anywhere else would hand out DNS records but never send or
 * report events. The narrowed enum is what MCP clients and the live
 * /openapi.json read, and an unserved region fails validation (422) before
 * any SES call.
 */
export const createDomainRequestSchema = (regions: readonly [string, ...string[]]) =>
  z
    .object({
      name: z
        .string()
        .trim()
        .refine((v) => HOSTNAME_RE.test(v), "must be a lowercase hostname"),
      region: z
        .enum(regions)
        .optional()
        .describe(
          "SES region of the identity, one of the regions this deployment serves (the values listed here; the first is the default). Any other region is rejected with 422. A domain has one region, fixed when it is added.",
        ),
      custom_return_path: z
        .string()
        .trim()
        .refine((v) => SUBDOMAIN_RE.test(v), "must be a lowercase DNS label")
        .default("send"),
      // Optional and additive: Resend's create has no tracking fields, so a
      // Resend-shaped call that omits them behaves exactly as before.
      open_tracking: z.boolean().optional().describe(OPEN_TRACKING_DESC),
      click_tracking: z.boolean().optional().describe(CLICK_TRACKING_DESC),
      tracking_subdomain: z
        .string()
        .trim()
        .refine((v) => SUBDOMAIN_RE.test(v), "must be a lowercase DNS label")
        .optional()
        .describe(TRACKING_SUBDOMAIN_DESC),
      // A new domain is never verified yet, so receiving: "enabled" is a 422
      // here; it is switched on with PATCH once the domain verifies.
      capabilities: domainCapabilitiesRequestSchema.optional(),
    })
    .openapi("CreateDomainRequest");

export const updateDomainRequestSchema = z
  .object({
    click_tracking: z.boolean().optional().describe(CLICK_TRACKING_DESC),
    open_tracking: z.boolean().optional().describe(OPEN_TRACKING_DESC),
    // Empty string or null clears the branded tracking subdomain.
    tracking_subdomain: z
      .string()
      .trim()
      .refine((v) => v === "" || SUBDOMAIN_RE.test(v), "must be a lowercase DNS label")
      .nullable()
      .optional()
      .describe(`${TRACKING_SUBDOMAIN_DESC} Empty string or null clears it.`),
    // Accepted by the SDK but unsupported here; the handler answers 422
    // instead of silently ignoring a security-relevant setting.
    tls: z.unknown().optional(),
    capabilities: domainCapabilitiesRequestSchema.optional(),
    receiving_catch_all: z
      .boolean()
      .optional()
      .describe(
        "MillionSend extension: store mail to addresses without an inbox (true) or refuse it at RCPT (false). Turning it on needs receiving enabled and, on MillionSend Cloud, a paid plan.",
      ),
    receiving_subdomains: z
      .boolean()
      .optional()
      .describe(
        "MillionSend extension: let every name directly under this domain send and receive through it, with no domain, DNS record or verification of its own (ada@acme.example.com on example.com; one level only). Turning it on needs the domain verified and receiving enabled, and adds a wildcard Receiving MX to records. Turning it off answers 409 while inboxes live on its subdomains.",
      ),
  })
  .openapi("UpdateDomainRequest");

const domainRecordSchema = z.object({
  record: z
    .string()
    .describe(
      "Which record this is: DKIM, SPF (the MAIL FROM MX and TXT rows), DMARC, Tracking (the branded tracking CNAME, present once a tracking subdomain is set) or Receiving (the MX inbound mail needs, present while receiving is enabled; it reads verified only when it is among the domain's lowest-numbered MX records; with receiving_subdomains on, a second one at *.the domain, checked by looking up a random name under it). Only the DKIM and SPF rows gate sending.",
    ),
  name: z.string(),
  type: z.string(),
  ttl: z.string(),
  status: z
    .string()
    .describe(
      "not_started | pending | verified | failed. DKIM and SPF rows combine public DNS with the provider's verification: found in DNS but not yet confirmed reads pending, a different published value reads failed, no record reads not_started. DMARC reads verified when a policy covers the domain — its own or a parent domain's (see inherited_from) — and not_started when none does. Tracking reads verified once its CNAME resolves.",
    ),
  value: z.string(),
  priority: z.number().optional(),
  live: z
    .enum(["found", "missing", "mismatch", "unknown"])
    .optional()
    .describe(
      "What public DNS answers for this record right now: found, missing, mismatch (a different value is published) or unknown (the lookup did not conclude). Omitted when no live check ran (the create response).",
    ),
  detail: z
    .string()
    .optional()
    .describe(
      "One sentence explaining a row that is not verified: found but awaiting the provider, the value that is published instead, no record at the name, or which parent DMARC policy covers the domain. Omitted when there is nothing to add.",
    ),
  inherited_from: z
    .string()
    .optional()
    .describe(
      "DMARC only: the _dmarc name whose policy covers this domain when it has no record of its own (RFC 7489 organizational-domain fallback).",
    ),
  policy: z
    .enum(["none", "quarantine", "reject"])
    .optional()
    .describe("DMARC only, alongside inherited_from: the inherited policy's p= value."),
});

const domainSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.string(),
  created_at: z.string(),
  region: z.string(),
  open_tracking: z.boolean(),
  click_tracking: z.boolean(),
  tracking_subdomain: z.string().nullable(),
  capabilities: z.object({
    sending: z
      .string()
      .describe(
        "enabled; on the shared row, disabled while the instance pauses sending from the shared domain",
      ),
    receiving: z
      .string()
      .describe(
        "enabled while the domain receives mail; always disabled on an instance that does not",
      ),
  }),
  receiving_catch_all: z
    .boolean()
    .describe(
      "MillionSend extension: whether mail to an address without an inbox is stored (true) or refused at RCPT (false)",
    ),
  receiving_subdomains: z
    .boolean()
    .describe(
      "MillionSend extension: whether names directly under this domain send and receive through it while receiving is enabled (see PATCH /domains/{id})",
    ),
  shared: z
    .boolean()
    .describe(
      "MillionSend extension: true on the team's subdomain of the shared inbox domain, a read-only row listed after the team's own domains (403 on changes) that POST /inboxes domain_id takes; false on the team's own domains",
    ),
  sending_mode: z
    .enum(["open", "reply_only", "receive_only"])
    .optional()
    .describe(
      "MillionSend extension, on the shared row only: what its inboxes' addresses may send. open starts conversations, reply_only replies inside their threads, receive_only sends nothing. Holds on names still apply per send: an address whose username or from_name imitates a brand, or one on an older label that does, replies only, even when the mode is open.",
    ),
  sending_mode_reason: z
    .enum(["plan", "instance"])
    .nullable()
    .optional()
    .describe(
      "MillionSend extension, on the shared row only: what holds sending below open: the team's plan or the instance; null when open",
    ),
});

export const createDomainResponseSchema = domainSchema
  .extend({ records: z.array(domainRecordSchema) })
  .openapi("CreateDomainResponse");

export const getDomainResponseSchema = domainSchema
  .extend({ object: z.literal("domain"), records: z.array(domainRecordSchema) })
  .openapi("GetDomainResponse");

export const listDomainsResponseSchema = z
  .object({ object: z.literal("list"), data: z.array(domainSchema), has_more: z.boolean() })
  .openapi("ListDomainsResponse");

export const domainIdResponseSchema = z
  .object({ object: z.literal("domain"), id: z.uuid() })
  .openapi("DomainIdResponse");

export const removeDomainResponseSchema = z
  .object({ object: z.literal("domain"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveDomainResponse");

/**
 * Webhooks — wire-compatible with the resend SDK's webhooks surface: the
 * endpoint URL field is `endpoint` (stored as webhook_endpoints.url), the
 * signing secret is `signing_secret` (returned on create and get, never in
 * list rows), and status only speaks enabled/disabled.
 */

// The SDK's WebhookEvent union is wider (contact.*, domain.*, …); only events
// this platform actually emits are accepted — anything else is a loud 422
// instead of a subscription that never fires.
const webhookEventSchema = z.enum(WEBHOOK_EVENT_TYPES);

const webhookWireStatusSchema = z.enum(["enabled", "disabled"]);

// https-only, mirroring the dashboard: a webhook target receives signed
// customer event data and must not travel plaintext.
const webhookEndpointUrl = z
  .url()
  .max(2048)
  .refine((value) => new URL(value).protocol === "https:", {
    message: "endpoint must be an https:// URL",
  });

const INBOX_IDS_DESC =
  "MillionSend extension: inbox events and email.received reach this endpoint only for these inboxes of the team (at most 100). null means every inbox.";
const webhookInboxIds = z.array(z.uuid()).max(100).nullable();

export const createWebhookRequestSchema = z
  .object({
    endpoint: webhookEndpointUrl,
    events: z.array(webhookEventSchema).min(1),
    inbox_ids: webhookInboxIds.optional().describe(`${INBOX_IDS_DESC} Omitted: every inbox.`),
    signing_secret: z
      .string()
      .optional()
      .describe(
        "Signing secret to use instead of minting one: whsec_ followed by base64 of 24-64 bytes, the format Resend/Svix issue. An existing secret carried over keeps the receiver verifying unchanged; when omitted, a new one is generated.",
      ),
  })
  .openapi("CreateWebhookRequest");

export const updateWebhookRequestSchema = z
  .object({
    endpoint: webhookEndpointUrl.optional(),
    events: z.array(webhookEventSchema).min(1).optional(),
    status: webhookWireStatusSchema.optional(),
    inbox_ids: webhookInboxIds.optional().describe(`${INBOX_IDS_DESC} Omitted: unchanged.`),
  })
  .openapi("UpdateWebhookRequest");

// events is nullable on the wire: null = subscribed to every event type
// (dashboard-created endpoints; the public API always writes an explicit list).
const webhookListItemSchema = z.object({
  id: z.uuid(),
  endpoint: z.string(),
  created_at: z.string(),
  status: webhookWireStatusSchema,
  events: z.array(z.string()).nullable(),
  inbox_ids: z.array(z.string()).nullable().describe(INBOX_IDS_DESC),
});

export const createWebhookResponseSchema = z
  .object({ object: z.literal("webhook"), id: z.uuid(), signing_secret: z.string() })
  .openapi("CreateWebhookResponse");

export const getWebhookResponseSchema = webhookListItemSchema
  .extend({
    object: z.literal("webhook"),
    signing_secret: z
      .string()
      .optional()
      .describe(
        "Not returned to a team member's MCP call; the dashboard shows members only its last 4 characters",
      ),
    previous_secret_expires_at: z
      .string()
      .nullable()
      .describe(
        "While set, deliveries are also signed with the secret this one replaced (a rotation's overlap window)",
      ),
  })
  .openapi("GetWebhookResponse");

export const rotateWebhookSecretRequestSchema = z
  .object({
    signing_secret: z
      .string()
      .optional()
      .describe(
        "New secret to sign with: whsec_ followed by base64 of 24-64 bytes. Omit to mint one.",
      ),
    overlap_hours: z
      .number()
      .int()
      .min(0)
      .max(WEBHOOK_ROTATION_MAX_OVERLAP_HOURS)
      .optional()
      .describe(
        `Hours the previous secret keeps signing alongside the new one (default ${WEBHOOK_ROTATION_DEFAULT_OVERLAP_HOURS}, max ${WEBHOOK_ROTATION_MAX_OVERLAP_HOURS}). Every delivery in the window carries both signatures, so a receiver holding either verifies; 0 drops the old secret at once.`,
      ),
  })
  .openapi("RotateWebhookSecretRequest");

export const rotateWebhookSecretResponseSchema = z
  .object({
    object: z.literal("webhook"),
    id: z.uuid(),
    signing_secret: z.string(),
    previous_secret_expires_at: z.string().nullable(),
  })
  .openapi("RotateWebhookSecretResponse");

export const listWebhooksResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(webhookListItemSchema),
    has_more: z.boolean(),
  })
  .openapi("ListWebhooksResponse");

export const webhookIdResponseSchema = z
  .object({ object: z.literal("webhook"), id: z.uuid() })
  .openapi("WebhookIdResponse");

export const removeWebhookResponseSchema = z
  .object({ object: z.literal("webhook"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveWebhookResponse");

/** API keys — wire-compatible with the resend SDK's apiKeys surface. */

export const createApiKeyRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    permission: z.enum(["full_access", "sending_access"]).default("full_access"),
    domain_id: z
      .uuid()
      .nullish()
      .describe(
        "Restricts the key to sending from this one verified domain of the team: a GET /domains " +
          "row with shared: false. Omitted or null, the key " +
          "inherits the calling key's scope: all domains, or the calling key's domain if it is " +
          "domain-scoped. A domain-scoped calling key cannot name any other domain " +
          "(403 restricted_api_key).",
      ),
    inbox_id: z
      .uuid()
      .nullish()
      .describe(
        "MillionSend extension: restricts the key to one inbox of the team. It reads that inbox's " +
          "threads, drafts and received mail and sends only from its address; every other route " +
          "answers 403 restricted_api_key. Needs full_access, can't be combined with domain_id, " +
          "and an inbox holds at most 5 active keys (outside the team's 25).",
      ),
  })
  .openapi("CreateApiKeyRequest");

export const createApiKeyResponseSchema = z
  .object({ id: z.uuid(), token: z.string() })
  .openapi("CreateApiKeyResponse");

export const listApiKeysResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        created_at: z.string(),
        last_used_at: z.string().nullable(),
        inbox_id: z
          .uuid()
          .nullable()
          .describe("MillionSend extension: the one inbox the key is restricted to, or null"),
      }),
    ),
    has_more: z.boolean(),
  })
  .openapi("ListApiKeysResponse");

export const removeApiKeyResponseSchema = z
  .object({ object: z.literal("api_key"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveApiKeyResponse");

// PATCH /contacts/{id}/topics: the SDK sends the topics array as the bare
// request body (contact-topics.ts posts `payload.topics`).
export const updateContactTopicsRequestSchema = z
  .array(z.object({ id: z.uuid(), subscription: subscriptionEnum }))
  .openapi("UpdateContactTopicsRequest");

export const updateContactTopicsResponseSchema = z
  .object({ id: z.uuid() })
  .openapi("UpdateContactTopicsResponse");

export const contactPreferencesLinkResponseSchema = z
  .object({
    object: z.literal("preferences_link"),
    contact: z.uuid(),
    url: z.url().describe("The contact's hosted preference page; no expiry, treat as a secret"),
  })
  .openapi("ContactPreferencesLinkResponse");

export const listContactTopicsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(contactTopicRowSchema),
    has_more: z.literal(false),
  })
  .openapi("ListContactTopicsResponse");

/**
 * Suppressions — wire-compatible with the resend SDK's suppressions surface
 * (incl. `suppressions.batch`). `origin` is the wire name of the internal
 * reason enum; `unsubscribe` is a documented superset value (the retained RFC
 * 8058 one-click opt-out) that Resend has no equivalent for.
 */

export {
  SUPPRESSION_ORIGIN_BY_REASON,
  type SuppressionOrigin,
  type SuppressionReason,
} from "@millionsend/core";

const suppressionOriginSchema = z.enum(["bounce", "complaint", "manual", "unsubscribe"]);

/** Resend caps batch bodies at 100 addresses; accepting 1000 is a documented superset. */
export const SUPPRESSION_BATCH_MAX = 1000;

export const listSuppressionsQuerySchema = listQuerySchema.extend({
  origin: suppressionOriginSchema
    .optional()
    .describe("Only suppressions of this origin: bounce, complaint, manual or unsubscribe"),
});

/**
 * Origin a caller may record on a new suppression: an import from another
 * provider keeps its bounce/complaint history, and a migrated opt-out list
 * keeps `unsubscribe` — which then behaves like a one-click opt-out (only an
 * explicit re-subscribe clears it).
 */
const suppressionWriteOriginSchema = suppressionOriginSchema
  .optional()
  .describe(
    "Origin recorded on rows this request creates (default manual): bounce, complaint, manual or unsubscribe; an address already suppressed keeps its origin",
  );

export const createSuppressionRequestSchema = z
  .object({
    email: z.email().describe("Bare email address to block; stored normalized (lowercase)"),
    origin: suppressionWriteOriginSchema,
  })
  .openapi("CreateSuppressionRequest");

export const batchAddSuppressionsRequestSchema = z
  .object({
    emails: z
      .array(z.email())
      .min(1)
      .max(SUPPRESSION_BATCH_MAX)
      .describe(`Addresses to block, up to ${SUPPRESSION_BATCH_MAX}; duplicates collapse`),
    origin: suppressionWriteOriginSchema,
  })
  .openapi("BatchAddSuppressionsRequest");

export const batchRemoveSuppressionsRequestSchema = z
  .object({
    emails: z
      .array(z.email())
      .min(1)
      .max(SUPPRESSION_BATCH_MAX)
      .optional()
      .describe(`Addresses to unblock, up to ${SUPPRESSION_BATCH_MAX}`),
    ids: z
      .array(z.uuid())
      .min(1)
      .max(SUPPRESSION_BATCH_MAX)
      .optional()
      .describe(`Suppression ids to remove, up to ${SUPPRESSION_BATCH_MAX}`),
  })
  .refine((v) => (v.emails === undefined) !== (v.ids === undefined), {
    message: "provide exactly one of emails or ids",
  })
  .openapi("BatchRemoveSuppressionsRequest");

const suppressionListItemSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  origin: suppressionOriginSchema,
  source_id: z.uuid().nullable().describe("Email id whose bounce/complaint created the entry"),
  created_at: z.string(),
});

export const suppressionIdResponseSchema = z
  .object({ object: z.literal("suppression"), id: z.uuid() })
  .openapi("SuppressionIdResponse");

export const getSuppressionResponseSchema = suppressionListItemSchema
  .extend({ object: z.literal("suppression") })
  .openapi("GetSuppressionResponse");

export const listSuppressionsResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(suppressionListItemSchema),
    has_more: z.boolean(),
  })
  .openapi("ListSuppressionsResponse");

export const removeSuppressionResponseSchema = z
  .object({ object: z.literal("suppression"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveSuppressionResponse");

export const batchAddSuppressionsResponseSchema = z
  .object({ data: z.array(suppressionIdResponseSchema) })
  .openapi("BatchAddSuppressionsResponse");

export const batchRemoveSuppressionsResponseSchema = z
  .object({ data: z.array(removeSuppressionResponseSchema) })
  .openapi("BatchRemoveSuppressionsResponse");

/**
 * Templates — wire-compatible with the resend SDK's templates surface.
 * MillionSend templates have no draft/publish cycle and no version history
 * (every save is live), so on the wire `status` is always "published",
 * `published_at` is created_at, `current_version_id` is the template id and
 * `has_unpublished_versions` is false. `from`, `reply_to` and `variables` are
 * not modelled: a value on write is a 422, reads emit null/null/[] so the key
 * set matches the SDK's Template type.
 */

export const TEMPLATE_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// A uuid-shaped alias would be unreachable: GET /templates/{id} resolves a
// uuid by id first.
const templateAliasSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(TEMPLATE_ALIAS_PATTERN, {
    message: "alias must be letters, digits, '.', '_' or '-', starting with a letter or digit",
  })
  .refine((a) => !z.uuid().safeParse(a).success, { message: "alias must not be a UUID" })
  .describe("Case-sensitive handle, unique per team; GET /templates/{alias} resolves it");

// Same limits as the dashboard editor.
const templateNameSchema = z.string().trim().min(1).max(200);
const templateSubjectSchema = z
  .string()
  .trim()
  .max(MAX_SUBJECT_LENGTH)
  .nullable()
  .describe('"" or null clears the subject');
const templateBodySchema = z.string().max(500_000);

// Declared so a caller's value reaches the handler (which 422s it) instead of
// being stripped as an unknown key.
const unsupportedTemplateFields = {
  from: z.string().nullable().optional().describe("Not supported yet: any value is a 422"),
  reply_to: z
    .union([z.string(), z.array(z.string())])
    .nullable()
    .optional()
    .describe("Not supported yet: any value is a 422"),
  variables: z
    .array(z.unknown())
    .optional()
    .describe("Not supported yet: a non-empty list is a 422"),
};

export const createTemplateRequestSchema = z
  .object({
    name: templateNameSchema,
    subject: templateSubjectSchema.optional(),
    html: templateBodySchema.min(1).describe("Stored as sent; the dashboard sanitizes at render"),
    text: templateBodySchema.nullable().optional().describe('"" or null clears the text part'),
    alias: templateAliasSchema.nullable().optional(),
    ...unsupportedTemplateFields,
  })
  .openapi("CreateTemplateRequest");

export const updateTemplateRequestSchema = z
  .object({
    name: templateNameSchema.optional(),
    subject: templateSubjectSchema.optional(),
    html: templateBodySchema.min(1).optional(),
    text: templateBodySchema.nullable().optional(),
    alias: templateAliasSchema.nullable().optional().describe("null clears the alias"),
    ...unsupportedTemplateFields,
  })
  .openapi("UpdateTemplateRequest");

const templateListItemSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  alias: z.string().nullable(),
  status: z.literal("published"),
  published_at: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const templateIdResponseSchema = z
  .object({ object: z.literal("template"), id: z.uuid() })
  .openapi("TemplateIdResponse");

export const getTemplateResponseSchema = templateListItemSchema
  .extend({
    object: z.literal("template"),
    current_version_id: z.uuid(),
    from: z.null(),
    subject: z.string().nullable(),
    reply_to: z.null(),
    html: z.string(),
    text: z.string().nullable(),
    variables: z.array(z.unknown()).describe("Always empty"),
    has_unpublished_versions: z.literal(false),
  })
  .openapi("GetTemplateResponse");

export const listTemplatesResponseSchema = z
  .object({
    object: z.literal("list"),
    data: z.array(templateListItemSchema),
    has_more: z.boolean(),
  })
  .openapi("ListTemplatesResponse");

export const removeTemplateResponseSchema = z
  .object({ object: z.literal("template"), id: z.uuid(), deleted: z.literal(true) })
  .openapi("RemoveTemplateResponse");
