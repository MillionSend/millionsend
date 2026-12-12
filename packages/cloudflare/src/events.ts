import type { CloudflareSendResult } from "./send.js";

/**
 * Cloudflare Email Service feedback, normalized into the event model the
 * worker's processSesEvent already runs on (the queue's SerializedSesEvent):
 * Delivery, DeliveryDelay, Bounce and Complaint, each joined to its email row by the provider message id the send recorded. Status, counters,
 * suppressions and webhooks then follow one path whichever provider sent.
 *
 * Cloudflare reports one event per recipient, from two places: the send
 * itself answers who was delivered, bounced or suppressed while the request
 * was open, and the event subscription (Queues → the events Worker → POST
 * /cloudflare/events) reports the rest. The two can describe the same
 * outcome, so a terminal outcome's dedupe key is built from the message,
 * the recipient and the outcome — not the event id — and the second copy
 * stops at the email_events unique key.
 */

export type ProviderEventType = "Delivery" | "DeliveryDelay" | "Bounce" | "Complaint";

/** Structurally the queue's SerializedSesEvent. */
export interface ProviderEvent {
  eventType: ProviderEventType;
  sesMessageId: string;
  emailId?: string;
  occurredAt: string;
  bounce?: {
    bounceType: "Permanent" | "Transient" | "Undetermined";
    bounceSubType: string;
    recipients: string[];
    diagnosticCode?: string;
  };
  complaint?: { complaintFeedbackType?: string; recipients: string[] };
  delivery?: { smtpResponse?: string; processingTimeMillis?: number };
  data: Record<string, unknown>;
}

export interface KeyedProviderEvent {
  event: ProviderEvent;
  /** The queue dedupe key and email_events.sns_message_id of the event. */
  dedupeKey: string;
}

/**
 * SES's subtype for mail its account suppression list kept from being
 * attempted: the bounce counts as unattempted (core sesAttempted), so it
 * stays out of the bounce rate the way Cloudflare's own suppressions should.
 */
export const SUPPRESSED_SUBTYPE = "OnAccountSuppressionList";

const EVENT_PREFIX = "cf.email.sending.message.";

/** Message ids compare bare: `<id@host>` and `id@host` name the same message. */
export function normalizeMessageId(id: string): string {
  return id.trim().replace(/^<(.*)>$/, "$1");
}

type Outcome = "delivered" | "bounced" | "suppressed" | "rejected" | "complained";

function outcomeKey(messageId: string, recipient: string, outcome: Outcome): string {
  return `cf:${normalizeMessageId(messageId)}:${recipient.toLowerCase()}:${outcome}`;
}

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.replaceAll("\0", "�") : undefined;

const obj = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function deliveryEvent(
  messageId: string,
  recipient: string,
  occurredAt: string,
  details: {
    smtpResponse?: string | undefined;
    processingTimeMillis?: number | undefined;
    provider?: string | undefined;
  },
): ProviderEvent {
  return {
    eventType: "Delivery",
    sesMessageId: normalizeMessageId(messageId),
    occurredAt,
    delivery: {
      ...(details.smtpResponse ? { smtpResponse: details.smtpResponse } : {}),
      ...(details.processingTimeMillis !== undefined
        ? { processingTimeMillis: details.processingTimeMillis }
        : {}),
    },
    data: {
      eventType: "Delivery",
      provider: "cloudflare",
      delivery: {
        recipients: [recipient],
        ...(details.smtpResponse ? { smtpResponse: details.smtpResponse } : {}),
        ...(details.processingTimeMillis !== undefined
          ? { processingTimeMillis: details.processingTimeMillis }
          : {}),
        ...(details.provider ? { remoteProvider: details.provider } : {}),
      },
    },
  };
}

function bounceEvent(
  messageId: string,
  recipient: string,
  occurredAt: string,
  bounce: {
    bounceType: "Permanent" | "Transient" | "Undetermined";
    bounceSubType: string;
    diagnosticCode?: string | undefined;
    status?: string | undefined;
  },
): ProviderEvent {
  return {
    eventType: "Bounce",
    sesMessageId: normalizeMessageId(messageId),
    occurredAt,
    bounce: {
      bounceType: bounce.bounceType,
      bounceSubType: bounce.bounceSubType,
      recipients: [recipient],
      ...(bounce.diagnosticCode ? { diagnosticCode: bounce.diagnosticCode } : {}),
    },
    // The shape the dashboard's event extractors and the platform breaker's
    // SQL read (SES's bounce object).
    data: {
      eventType: "Bounce",
      provider: "cloudflare",
      bounce: {
        bounceType: bounce.bounceType,
        bounceSubType: bounce.bounceSubType,
        bouncedRecipients: [
          {
            emailAddress: recipient,
            ...(bounce.diagnosticCode ? { diagnosticCode: bounce.diagnosticCode } : {}),
            ...(bounce.status ? { status: bounce.status } : {}),
          },
        ],
      },
    },
  };
}

/**
 * The outcomes a send answered with, as events: who was delivered, who was
 * refused for good, and who Cloudflare's suppression list kept back. Queued
 * recipients produce nothing here; their events come later.
 */
export function immediateSendEvents(
  result: Pick<CloudflareSendResult, "messageId" | "delivered" | "permanentBounces" | "suppressed">,
  context: { emailId: string; at?: Date },
): KeyedProviderEvent[] {
  const occurredAt = (context.at ?? new Date()).toISOString();
  const withEmail = (event: ProviderEvent): ProviderEvent => ({
    ...event,
    emailId: context.emailId,
  });
  return [
    ...result.delivered.map((recipient) => ({
      event: withEmail(deliveryEvent(result.messageId, recipient, occurredAt, {})),
      dedupeKey: outcomeKey(result.messageId, recipient, "delivered"),
    })),
    ...result.permanentBounces.map((recipient) => ({
      event: withEmail(
        bounceEvent(result.messageId, recipient, occurredAt, {
          bounceType: "Permanent",
          bounceSubType: "General",
        }),
      ),
      dedupeKey: outcomeKey(result.messageId, recipient, "bounced"),
    })),
    ...result.suppressed.map((recipient) => ({
      event: withEmail(
        bounceEvent(result.messageId, recipient, occurredAt, {
          bounceType: "Permanent",
          bounceSubType: SUPPRESSED_SUBTYPE,
          diagnosticCode: "Recipient is on the Cloudflare suppression list",
        }),
      ),
      dedupeKey: outcomeKey(result.messageId, recipient, "suppressed"),
    })),
  ];
}

/**
 * One event-subscription message (`cf.email.sending.message.*`) as a
 * normalized event, or null for anything else: another source, an event
 * type this version does not know, or a payload without the message id and
 * recipient the join needs. With `accountId`, events of any other account
 * are refused too.
 */
export function parseCloudflareEvent(
  raw: unknown,
  options: { accountId?: string | undefined } = {},
): KeyedProviderEvent | null {
  const envelope = obj(raw);
  const type = str(envelope?.type);
  if (!envelope || !type?.startsWith(EVENT_PREFIX)) return null;
  const metadata = obj(envelope.metadata);
  if (options.accountId && str(metadata?.accountId) !== options.accountId) return null;
  const payload = obj(envelope.payload);
  const messageId = str(payload?.messageId);
  const recipient = str(payload?.recipient);
  if (!payload || !messageId || !recipient) return null;
  const timestamp = new Date(str(metadata?.eventTimestamp) ?? Date.now());
  if (Number.isNaN(timestamp.getTime())) return null;
  const occurredAt = timestamp.toISOString();
  const delivery = obj(payload.delivery);
  const smtpResponse = str(delivery?.smtpResponse);
  const enhanced = str(delivery?.smtpEnhancedStatusCode);
  const eventId = str(payload.eventId);
  const name = type.slice(EVENT_PREFIX.length);
  const source = obj(envelope.source);
  const trace = {
    type,
    ...(eventId ? { eventId } : {}),
    ...(str(source?.domain) ? { domain: str(source?.domain) } : {}),
  };

  const keyed = (event: ProviderEvent, outcome: Outcome | null): KeyedProviderEvent | null => {
    const dedupeKey = outcome
      ? outcomeKey(messageId, recipient, outcome)
      : eventId
        ? `cf:event:${eventId}`
        : null;
    if (!dedupeKey) return null;
    return { event: { ...event, data: { ...event.data, cloudflare: trace } }, dedupeKey };
  };

  switch (name) {
    case "delivered": {
      const ms = delivery?.deliveryTimeMs;
      return keyed(
        deliveryEvent(messageId, recipient, occurredAt, {
          ...(smtpResponse ? { smtpResponse } : {}),
          ...(typeof ms === "number" ? { processingTimeMillis: ms } : {}),
          ...(str(delivery?.provider) ? { provider: str(delivery?.provider) } : {}),
        }),
        "delivered",
      );
    }
    case "deferred": {
      const bounce = obj(payload.bounce);
      const diagnosticCode = smtpResponse ?? str(bounce?.reason);
      return keyed(
        {
          eventType: "DeliveryDelay",
          sesMessageId: normalizeMessageId(messageId),
          occurredAt,
          data: {
            eventType: "DeliveryDelay",
            provider: "cloudflare",
            deliveryDelay: {
              delayedRecipients: [
                {
                  emailAddress: recipient,
                  ...(diagnosticCode ? { diagnosticCode } : {}),
                  ...(enhanced ? { status: enhanced } : {}),
                },
              ],
            },
          },
        },
        // Each retry is its own event: the event id, not the outcome, dedupes it.
        null,
      );
    }
    case "bounced": {
      const bounce = obj(payload.bounce);
      const kind = str(bounce?.type);
      return keyed(
        bounceEvent(messageId, recipient, occurredAt, {
          bounceType:
            kind === "hard" ? "Permanent" : kind === "soft" ? "Transient" : "Undetermined",
          bounceSubType: "General",
          diagnosticCode: smtpResponse ?? str(bounce?.reason),
          status: enhanced,
        }),
        "bounced",
      );
    }
    case "failed": {
      // Cloudflare gave up without a verdict from the receiver: bounced,
      // but not for good, so the address is not suppressed.
      const failure = obj(payload.failure);
      return keyed(
        bounceEvent(messageId, recipient, occurredAt, {
          bounceType: "Undetermined",
          bounceSubType: "General",
          diagnosticCode: smtpResponse ?? str(failure?.reason),
          status: enhanced,
        }),
        "bounced",
      );
    }
    case "rejected": {
      const rejection = obj(payload.rejection);
      const reason = str(rejection?.reason);
      if (reason === "suppressed") {
        return keyed(
          bounceEvent(messageId, recipient, occurredAt, {
            bounceType: "Permanent",
            bounceSubType: SUPPRESSED_SUBTYPE,
            diagnosticCode:
              str(rejection?.detail) ?? "Recipient is on the Cloudflare suppression list",
          }),
          "suppressed",
        );
      }
      // One recipient's refusal. SES's Reject covers the whole message and
      // would mark the email failed though its other recipients got it, so
      // this bounces like a failed delivery: not for good, no suppression.
      return keyed(
        bounceEvent(messageId, recipient, occurredAt, {
          bounceType: "Undetermined",
          bounceSubType: "General",
          diagnosticCode: str(rejection?.detail) ?? reason,
        }),
        "rejected",
      );
    }
    case "complained": {
      const complaint = obj(payload.complaint);
      const feedbackType = str(complaint?.type) ?? "abuse";
      return keyed(
        {
          eventType: "Complaint",
          sesMessageId: normalizeMessageId(messageId),
          occurredAt,
          complaint: { complaintFeedbackType: feedbackType, recipients: [recipient] },
          data: {
            eventType: "Complaint",
            provider: "cloudflare",
            complaint: {
              complaintFeedbackType: feedbackType,
              complainedRecipients: [{ emailAddress: recipient }],
            },
          },
        },
        "complained",
      );
    }
    default:
      return null;
  }
}
