import { describe, expect, it } from "vitest";
import { signBridgeRequest, verifyBridgeRequest } from "../src/bridge.js";
import { accountOverviewFromLimits, getSendingLimits } from "../src/limits.js";
import { deleteAccountSuppression } from "../src/suppressions.js";
import { fail, fakeClient, ok } from "./fake-fetch.js";

const SECRET = "s".repeat(40);
const NOW = new Date("2026-12-11T10:00:00Z");

describe("bridge signature", () => {
  it("verifies its own signature and refuses a changed body, a stale time and a wrong secret", async () => {
    const body = JSON.stringify({ events: [{ type: "cf.email.sending.message.delivered" }] });
    const headers = await signBridgeRequest({ secret: SECRET, id: "batch-1", body, now: NOW });
    const get = new Headers(headers);
    await expect(
      verifyBridgeRequest({ secret: SECRET, headers: get, body, now: NOW }),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(
      verifyBridgeRequest({ secret: SECRET, headers: get, body: `${body} `, now: NOW }),
    ).resolves.toEqual({ ok: false, reason: "bad_signature" });
    await expect(
      verifyBridgeRequest({
        secret: SECRET,
        headers: get,
        body,
        now: new Date(NOW.getTime() + 10 * 60_000),
      }),
    ).resolves.toEqual({ ok: false, reason: "stale_timestamp" });
    await expect(
      verifyBridgeRequest({ secret: `${SECRET}x`, headers: get, body, now: NOW }),
    ).resolves.toEqual({ ok: false, reason: "bad_signature" });
    await expect(
      verifyBridgeRequest({ secret: SECRET, headers: new Headers(), body, now: NOW }),
    ).resolves.toEqual({ ok: false, reason: "missing_headers" });
  });

  it("accepts any listed v1 signature", async () => {
    const body = "{}";
    const headers = await signBridgeRequest({ secret: SECRET, id: "b", body, now: NOW });
    const rotated = new Headers({
      ...headers,
      "webhook-signature": `v1,AAAA ${headers["webhook-signature"]}`,
    });
    await expect(
      verifyBridgeRequest({ secret: SECRET, headers: rotated, body, now: NOW }),
    ).resolves.toEqual({ ok: true });
  });
});

describe("limits", () => {
  it("maps Cloudflare's daily quota onto the account overview the send controls read", async () => {
    const { client, calls } = fakeClient([
      () =>
        ok({
          quota: { unit: "day", value: 1000 },
          recipient_mode: "verified_only",
          usage: { over_quota: false, resets_at: "2026-12-12T00:00:00Z", sent: 42 },
        }),
    ]);
    const limits = await getSendingLimits(client);
    expect(calls[0]?.path).toBe("/accounts/acc123/email/sending/limits");
    expect(accountOverviewFromLimits(limits, 10)).toEqual({
      sendingEnabled: true,
      productionAccess: false,
      enforcementStatus: null,
      pricingPlan: null,
      quota: { max24h: 1000, sentLast24h: 42, maxSendRate: 10 },
    });
  });

  it("reads no quota as unlimited", () => {
    expect(
      accountOverviewFromLimits({ quota: null, recipientMode: "arbitrary", usage: null }, 5).quota,
    ).toEqual({ max24h: -1, sentLast24h: 0, maxSendRate: 5 });
  });
});

describe("deleteAccountSuppression", () => {
  it("deletes every mutable entry for the address", async () => {
    const { client, calls } = fakeClient([
      (c) =>
        c.method === "GET"
          ? ok([
              { id: "s1", email: "a@x.org", read_only: false },
              { id: "s2", email: "a@x.org", read_only: true },
            ])
          : undefined,
      (c) => (c.method === "DELETE" ? ok({ id: "s1" }) : undefined),
    ]);
    await expect(deleteAccountSuppression(client, "a@x.org")).resolves.toBe("removed");
    expect(calls[0]?.query).toMatchObject({ email: "a@x.org" });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual([
      "/accounts/acc123/email/sending/suppressions/s1",
    ]);
  });

  it("answers absent and read-only without deleting, and tolerates a vanished entry", async () => {
    const none = fakeClient([() => ok([])]);
    await expect(deleteAccountSuppression(none.client, "a@x.org")).resolves.toBe("absent");
    const locked = fakeClient([() => ok([{ id: "s2", read_only: true }])]);
    await expect(deleteAccountSuppression(locked.client, "a@x.org")).resolves.toBe("read_only");
    const raced = fakeClient([
      (c) => (c.method === "GET" ? ok([{ id: "s1" }]) : undefined),
      () => fail(404, 10000, "not found"),
    ]);
    await expect(deleteAccountSuppression(raced.client, "a@x.org")).resolves.toBe("removed");
  });
});
