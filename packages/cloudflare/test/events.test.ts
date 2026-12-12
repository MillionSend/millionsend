import { describe, expect, it } from "vitest";
import { immediateSendEvents, parseCloudflareEvent, SUPPRESSED_SUBTYPE } from "../src/events.js";

const envelope = (name: string, payload: Record<string, unknown>, accountId = "acc123") => ({
  type: `cf.email.sending.message.${name}`,
  source: { type: "email.sending", zoneId: "z", domain: "example.com" },
  payload: {
    eventId: `evt-${name}`,
    messageId: "<msg-1@example.com>",
    sender: "news@example.com",
    recipient: "User@Example.org",
    ...payload,
  },
  metadata: {
    accountId,
    eventSubscriptionId: "sub",
    eventSchemaVersion: 1,
    eventTimestamp: "2026-12-11T10:00:00.000Z",
  },
});

describe("parseCloudflareEvent", () => {
  it("maps a delivery, keyed by message, recipient and outcome", () => {
    const parsed = parseCloudflareEvent(
      envelope("delivered", {
        terminal: true,
        delivery: { status: "delivered", deliveryTimeMs: 840, smtpResponse: "250 2.0.0 OK" },
      }),
    );
    expect(parsed?.dedupeKey).toBe("cf:msg-1@example.com:user@example.org:delivered");
    expect(parsed?.event).toMatchObject({
      eventType: "Delivery",
      sesMessageId: "msg-1@example.com",
      occurredAt: "2026-12-11T10:00:00.000Z",
      delivery: { smtpResponse: "250 2.0.0 OK", processingTimeMillis: 840 },
      data: { provider: "cloudflare", delivery: { recipients: ["User@Example.org"] } },
    });
  });

  it("maps hard and soft bounces, and a failure as an undetermined bounce", () => {
    const hard = parseCloudflareEvent(
      envelope("bounced", {
        delivery: { status: "bounced", smtpResponse: "550 5.1.1 no such user" },
        bounce: { type: "hard", classification: "permanent_failure", reason: "unknown user" },
      }),
    );
    expect(hard?.event.bounce).toEqual({
      bounceType: "Permanent",
      bounceSubType: "General",
      recipients: ["User@Example.org"],
      diagnosticCode: "550 5.1.1 no such user",
    });
    expect(hard?.event.data.bounce).toMatchObject({
      bouncedRecipients: [{ emailAddress: "User@Example.org" }],
    });
    const failed = parseCloudflareEvent(
      envelope("failed", {
        delivery: { status: "failed" },
        failure: { reason: "delivery_failed" },
      }),
    );
    expect(failed?.event.bounce).toMatchObject({
      bounceType: "Undetermined",
      diagnosticCode: "delivery_failed",
    });
  });

  it("keys every deferral by its own event id", () => {
    const deferred = parseCloudflareEvent(
      envelope("deferred", {
        terminal: false,
        delivery: { status: "deferred", smtpResponse: "451 try later" },
        bounce: { type: "soft", classification: "temporary_failure" },
      }),
    );
    expect(deferred?.dedupeKey).toBe("cf:event:evt-deferred");
    expect(deferred?.event.eventType).toBe("DeliveryDelay");
  });

  it("reads a suppression rejection as an unattempted bounce, and any other as one recipient's", () => {
    const suppressed = parseCloudflareEvent(
      envelope("rejected", { rejection: { reason: "suppressed", party: "recipient" } }),
    );
    expect(suppressed?.event.bounce).toMatchObject({
      bounceType: "Permanent",
      bounceSubType: SUPPRESSED_SUBTYPE,
    });
    expect(suppressed?.dedupeKey).toBe("cf:msg-1@example.com:user@example.org:suppressed");
    const other = parseCloudflareEvent(
      envelope("rejected", { rejection: { reason: "policy", detail: "blocked" } }),
    );
    expect(other?.event.bounce).toMatchObject({
      bounceType: "Undetermined",
      recipients: ["User@Example.org"],
      diagnosticCode: "blocked",
    });
    expect(other?.dedupeKey).toBe("cf:msg-1@example.com:user@example.org:rejected");
  });

  it("maps a complaint", () => {
    const parsed = parseCloudflareEvent(envelope("complained", { complaint: { type: "abuse" } }));
    expect(parsed?.event).toMatchObject({
      eventType: "Complaint",
      complaint: { complaintFeedbackType: "abuse", recipients: ["User@Example.org"] },
    });
  });

  it("ignores other sources, unknown types, payloads without a join key and foreign accounts", () => {
    expect(parseCloudflareEvent({ type: "cf.queues.message", payload: {} })).toBeNull();
    expect(parseCloudflareEvent(envelope("opened", {}))).toBeNull();
    expect(parseCloudflareEvent(envelope("delivered", { messageId: undefined }))).toBeNull();
    expect(
      parseCloudflareEvent(envelope("delivered", {}, "other"), { accountId: "acc123" }),
    ).toBeNull();
    expect(parseCloudflareEvent(null)).toBeNull();
  });
});

describe("immediateSendEvents", () => {
  it("turns the send's answer into events that share keys with the subscription's", () => {
    const events = immediateSendEvents(
      {
        messageId: "msg-1@example.com",
        delivered: ["a@example.org"],
        permanentBounces: ["user@example.org"],
        suppressed: ["c@example.org"],
      },
      { emailId: "email-1", at: new Date("2026-12-11T10:00:00.000Z") },
    );
    expect(events.map((e) => e.dedupeKey)).toEqual([
      "cf:msg-1@example.com:a@example.org:delivered",
      "cf:msg-1@example.com:user@example.org:bounced",
      "cf:msg-1@example.com:c@example.org:suppressed",
    ]);
    expect(events.every((e) => e.event.emailId === "email-1")).toBe(true);
    // The subscription's copy of the same bounce collapses onto the same key.
    const async = parseCloudflareEvent(
      envelope("bounced", { bounce: { type: "hard" }, delivery: { status: "bounced" } }),
    );
    expect(async?.dedupeKey).toBe(events[1]?.dedupeKey);
  });
});
