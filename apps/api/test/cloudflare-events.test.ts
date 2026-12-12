import { randomBytes } from "node:crypto";
import type { KeyedProviderEvent } from "@millionsend/cloudflare";
import { signBridgeRequest } from "@millionsend/cloudflare/bridge";
import { EnvKeyring } from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { createTestDb } from "@millionsend/test-utils";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApi } from "../src/app.js";

/**
 * The events Worker's endpoint: nothing without a valid signature gets in,
 * and each recognized event becomes one queued job keyed on its dedupe key.
 */

const SECRET = "s".repeat(40);
let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createApi>;
let enqueued: KeyedProviderEvent[];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  app = createApi({
    db,
    keyring: EnvKeyring.fromBase64(randomBytes(32).toString("base64")),
    isCloud: false,
    enqueueEmailSend: async () => {},
    cloudflareEvents: {
      secret: SECRET,
      accountId: "acc-1",
      enqueueProviderEvents: async (events) => {
        enqueued.push(...events);
      },
    },
  });
});
beforeEach(() => {
  enqueued = [];
});
afterAll(() => close());

const event = (overrides: Record<string, unknown> = {}) => ({
  type: "cf.email.sending.message.delivered",
  source: { type: "email.sending", zoneId: "z", domain: "acme.dev" },
  payload: {
    eventId: "e1",
    messageId: "<m1@acme.dev>",
    sender: "news@acme.dev",
    recipient: "Reader@Example.org",
    delivery: { status: "delivered", smtpResponse: "250 2.0.0 OK" },
  },
  metadata: { accountId: "acc-1", eventTimestamp: "2026-12-01T10:00:00.000Z" },
  ...overrides,
});

async function post(body: string, headers: Record<string, string>) {
  return app.request("/cloudflare/events", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

it("queues a signed batch's events under their dedupe keys", async () => {
  const body = JSON.stringify({ events: [event()] });
  const res = await post(body, await signBridgeRequest({ secret: SECRET, id: "b1", body }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, accepted: 1, dropped: 0 });
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]?.dedupeKey).toBe("cf:m1@acme.dev:reader@example.org:delivered");
  expect(enqueued[0]?.event).toMatchObject({ eventType: "Delivery", sesMessageId: "m1@acme.dev" });
});

it("drops events of another account or of an unknown type, and acknowledges them", async () => {
  const body = JSON.stringify({
    events: [
      event({ metadata: { accountId: "someone-else", eventTimestamp: "2026-12-01T10:00:00Z" } }),
      event({ type: "cf.email.sending.message.unknown" }),
      event(),
    ],
  });
  const res = await post(body, await signBridgeRequest({ secret: SECRET, id: "b2", body }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, accepted: 1, dropped: 2 });
  expect(enqueued).toHaveLength(1);
});

it("refuses a batch signed with another secret, a tampered body, or no signature", async () => {
  const body = JSON.stringify({ events: [event()] });
  const wrong = await signBridgeRequest({ secret: "x".repeat(40), id: "b3", body });
  expect((await post(body, wrong)).status).toBe(401);
  const signed = await signBridgeRequest({ secret: SECRET, id: "b4", body });
  expect((await post(body.replace("acme", "evil"), signed)).status).toBe(401);
  expect((await post(body, {})).status).toBe(401);
  expect(enqueued).toEqual([]);
});

it("refuses a stale signature", async () => {
  const body = JSON.stringify({ events: [event()] });
  const old = await signBridgeRequest({
    secret: SECRET,
    id: "b5",
    body,
    now: new Date(Date.now() - 3_600_000),
  });
  expect((await post(body, old)).status).toBe(401);
});

it("refuses a signed body that is not a batch", async () => {
  const body = JSON.stringify({ event: event() });
  const res = await post(body, await signBridgeRequest({ secret: SECRET, id: "b6", body }));
  expect(res.status).toBe(400);
});

it("does not exist without the secret", async () => {
  const bare = createApi({
    db,
    keyring: EnvKeyring.fromBase64(randomBytes(32).toString("base64")),
    isCloud: false,
    enqueueEmailSend: async () => {},
  });
  const res = await bare.request("/cloudflare/events", { method: "POST", body: "{}" });
  expect(res.status).toBe(404);
});
