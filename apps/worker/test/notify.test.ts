import { randomBytes, randomUUID } from "node:crypto";
import {
  EnvKeyring,
  encryptWebhookSecret,
  formatMailDate,
  generateWebhookSecret,
  type QueuedWebhookDelivery,
  utcDay,
  WEBHOOK_MAX_ATTEMPTS,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import {
  createTeam,
  createTestDb,
  createWebhookEndpoint,
  LURE_NAMES,
  mailLinks,
  readable,
} from "@millionsend/test-utils";
import { eq, like, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepNotifications } from "../src/handlers/notify.js";
import { createSystemMailer } from "../src/system-mail.js";

let db: Db;
let close: () => Promise<void>;
let teamId: string;
let sends: { to: string; subject: string; text: string; html?: string }[];
let enqueued: string[];

const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  teamId = await createTeam(db, "notify-team");
  await db.insert(schema.user).values({ id: "owner", name: "Owner", email: "owner@example.com" });
  await db.insert(schema.teamMembers).values({ teamId, userId: "owner", role: "owner" });
  const id = randomUUID();
  const secret = generateWebhookSecret();
  const encrypted = await encryptWebhookSecret(secret, keyring, { teamId, rowId: id });
  await db.insert(schema.webhookEndpoints).values({
    id,
    teamId,
    url: "https://receiver.example.com/hook",
    secretCiphertext: encrypted.ciphertext,
    secretIv: encrypted.iv,
    secretWrappedDek: encrypted.wrappedDek,
    secretKeyVersion: encrypted.keyVersion,
    secretLast4: secret.slice(-4),
    events: null,
  });
  sends = [];
  enqueued = [];
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

const deps = (isCloud = true, now?: Date) => ({
  isCloud,
  mailer: {
    send: async (to: string, m: { subject: string; text: string; html: string }) => {
      sends.push({ to, subject: m.subject, text: m.text, html: m.html });
    },
  },
  enqueueWebhook: async (rows: readonly QueuedWebhookDelivery[]) => {
    enqueued.push(...rows.map((r) => r.id));
  },
  appBaseUrl: "https://app.example.test",
  ...(now ? { now } : {}),
});

async function counters(
  values: Partial<typeof schema.usageCounters.$inferInsert>,
  day = utcDay(),
  team = teamId,
) {
  await db
    .insert(schema.usageCounters)
    .values({ teamId: team, day, ...values })
    .onConflictDoUpdate({
      target: [schema.usageCounters.teamId, schema.usageCounters.day],
      set: values,
    });
}

async function deliveries() {
  return db
    .select({ type: schema.webhookDeliveries.eventType, payload: schema.webhookDeliveries.payload })
    .from(schema.webhookDeliveries);
}

it("quota warning at 80% fires once per UTC day, by email and webhook", async () => {
  await counters({ accepted: 80 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ to: "owner@example.com" });
  expect(sends[0]?.subject).toContain("80%");
  const rows = await deliveries();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.type).toBe("quota.warning");
  expect(rows[0]?.payload).toMatchObject({
    type: "quota.warning",
    data: {
      used: 80,
      limit: 100,
      period: "day",
      dashboard_url: "https://app.example.test/settings/billing",
    },
  });
  expect(enqueued).toHaveLength(1);

  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  expect(sends).toHaveLength(1);
});

it("quota reached fires once, on top of the earlier warning", async () => {
  await counters({ accepted: 80 });
  await sweepNotifications(db, deps());
  await counters({ accepted: 105 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends.map((s) => s.subject)).toEqual([
    expect.stringContaining("80%"),
    expect.stringContaining("quota reached"),
  ]);
  // 105 accepted against a 150 ceiling: the mail states the real headroom.
  expect(sends[1]?.text).toContain("45 more still go out today");
  expect(sends[1]?.text).toContain("50% past the quota");
  expect((await deliveries()).map((d) => d.type)).toEqual(["quota.warning", "quota.reached"]);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
});

it("quota paused fires once when the ceiling is reached, after warning and reached", async () => {
  await counters({ accepted: 80 });
  await sweepNotifications(db, deps());
  await counters({ accepted: 100 });
  await sweepNotifications(db, deps());
  await counters({ accepted: 150 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends.map((s) => s.subject)).toEqual([
    expect.stringContaining("80%"),
    expect.stringContaining("quota reached"),
    "Sending paused until the quota resets",
  ]);
  expect(sends[2]?.text).toContain("50% past its 100 quota");
  expect((await deliveries()).map((d) => d.type)).toEqual([
    "quota.warning",
    "quota.reached",
    "quota.paused",
  ]);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
});

async function monthlyPlan(overage = false) {
  const periodStart = new Date(Date.now() - 10 * DAY);
  const periodEnd = new Date(Date.now() + 20 * DAY);
  await db
    .update(schema.teams)
    .set({
      plan: "pro",
      planQuota: 100_000,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      overageEnabled: overage,
    })
    .where(eq(schema.teams.id, teamId));
  const used = async (accepted: number) => {
    await db
      .insert(schema.usagePeriods)
      .values({ teamId, periodStart, accepted })
      .onConflictDoUpdate({
        target: [schema.usagePeriods.teamId, schema.usagePeriods.periodStart],
        set: { accepted },
      });
  };
  return { periodStart, periodEnd, used };
}

it("monthly quota warning and reached fire once per billing period, with the period in the payload", async () => {
  const { periodStart, periodEnd, used } = await monthlyPlan();
  // The day's counter is uncapped on a monthly plan: no daily notice.
  await counters({ accepted: 5_000 });
  await used(80_000);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toContain("80% of this period's sending quota");
  expect(sends[0]?.text).toContain("80,000 of the 100,000 emails");
  expect(sends[0]?.text).toContain(formatMailDate("en", periodEnd));
  expect(sends[0]?.text).toContain("Turn on overage in Billing");
  const [row] = await deliveries();
  expect(row?.type).toBe("quota.warning");
  expect(row?.payload).toMatchObject({
    data: {
      used: 80_000,
      limit: 100_000,
      period: "month",
      overage: false,
      resets_at: periodEnd.toISOString(),
      dashboard_url: "https://app.example.test/settings/billing",
    },
  });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });

  await used(100_000);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[1]?.subject).toBe("This period's sending quota reached");
  expect(sends[1]?.text).toContain(
    `New API sends are refused until the period renews on ${formatMailDate("en", periodEnd)} or overage is turned on in Billing; broadcasts park until then.`,
  );
  expect((await deliveries()).map((d) => d.type)).toEqual(["quota.warning", "quota.reached"]);
  expect(
    (
      await db
        .select({ kind: schema.teamNotifications.kind, key: schema.teamNotifications.periodKey })
        .from(schema.teamNotifications)
        .where(like(schema.teamNotifications.kind, "quota.%"))
    ).sort((a, b) => a.kind.localeCompare(b.kind)),
  ).toEqual([
    { kind: "quota.reached", key: periodStart.toISOString() },
    { kind: "quota.warning", key: periodStart.toISOString() },
  ]);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
});

it("monthly quota reached with overage on says sends now bill", async () => {
  const { used } = await monthlyPlan(true);
  await used(100_500);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[0]?.text).toContain(
    "Sends past the quota now bill at your plan's overage rate and show on the next invoice.",
  );
  expect(sends[0]?.text).toContain(
    "They stop at 5 times the included volume (500,000) until the period renews on",
  );
  const [row] = await deliveries();
  expect(row?.payload).toMatchObject({
    type: "quota.reached",
    data: { used: 100_500, limit: 100_000, period: "month", overage: true },
  });
});

it("monthly quota reached while a payment is past due says overage waits for the invoice", async () => {
  const { used } = await monthlyPlan(true);
  await db.update(schema.teams).set({ planStatus: "past_due" }).where(eq(schema.teams.id, teamId));
  await used(100_000);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[0]?.text).toContain(
    "A payment is past due, so overage is paused: new API sends are refused and broadcasts park until the failed invoice is paid.",
  );
  const [row] = await deliveries();
  expect(row?.payload).toMatchObject({
    type: "quota.reached",
    data: { used: 100_000, limit: 100_000, period: "month", overage: false },
  });
});

it("monthly quota reached while past due with overage off gives the plain advice", async () => {
  const { used } = await monthlyPlan(false);
  await db.update(schema.teams).set({ planStatus: "past_due" }).where(eq(schema.teams.id, teamId));
  await used(100_000);
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[0]?.text).toContain("New API sends are refused until the period renews on");
  expect(sends[0]?.text).not.toContain("past due");
});

it("a monthly period that rolled before its renewal webhook is judged by the row keyed at the old period end", async () => {
  const { periodEnd, used } = await monthlyPlan();
  // Last period's row, also full: judged in its own period, never again.
  await used(100_000);
  await db
    .insert(schema.usagePeriods)
    .values({ teamId, periodStart: periodEnd, accepted: 100_000 });
  const later = new Date(periodEnd.getTime() + 3_600_000);
  expect(await sweepNotifications(db, deps(true, later))).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toBe("This period's sending quota reached");
  expect(
    await db
      .select({ kind: schema.teamNotifications.kind, key: schema.teamNotifications.periodKey })
      .from(schema.teamNotifications)
      .where(like(schema.teamNotifications.kind, "quota.%")),
  ).toEqual([{ kind: "quota.reached", key: periodEnd.toISOString() }]);
});

it("self-host has no quota to notify about", async () => {
  await counters({ accepted: 100 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(sends).toHaveLength(0);
});

it("deliverability pause fires once per episode and again after recovery", async () => {
  await counters({ sent: 200, complained: 3 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toBe("Sending paused (complaint rate)");
  expect(sends[0]?.text).toContain("complaint rate on mail sent over the last 2 days reached");
  const [row] = await deliveries();
  expect(row?.type).toBe("deliverability.paused");
  expect(row?.payload).toMatchObject({
    data: { metric: "complaint", limit: 0.001, window_days: 2 },
  });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });

  // Recovery clears the episode; a new one notifies again.
  await counters({ sent: 200, complained: 0 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  await counters({ sent: 200, complained: 3 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
});

describe("a Free pool", () => {
  /** The suite's team and a newer sibling, both Free teams the owner created. */
  async function pooled(): Promise<string> {
    await db
      .update(schema.teams)
      .set({ poolOwnerId: "owner", createdAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.teams.id, teamId));
    const sibling = await createTeam(db, "notify-sibling", { poolOwnerId: "owner" });
    await db.insert(schema.teamMembers).values({ teamId: sibling, userId: "owner", role: "owner" });
    await createWebhookEndpoint(db, sibling, null);
    return sibling;
  }
  const claims = (kind: string) =>
    db
      .select({ teamId: schema.teamNotifications.teamId })
      .from(schema.teamNotifications)
      .where(eq(schema.teamNotifications.kind, kind));

  it("hears about the shared daily count once, measured on the pool's own line", async () => {
    const sibling = await pooled();
    await counters({ accepted: 50 });
    await counters({ accepted: 40 }, utcDay(), sibling);
    await db.insert(schema.freePoolUsage).values({ ownerId: "owner", day: utcDay(), accepted: 90 });
    expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
    expect(sends[0]?.text).toContain(
      "every Free team created by the same person shares this daily limit",
    );
    const fired = await deliveries();
    expect(fired).toHaveLength(1);
    expect(fired[0]?.payload).toMatchObject({
      type: "quota.warning",
      data: { used: 90, limit: 100, ceiling: 150 },
    });
    // Claimed on the pool's oldest team, so no sweep and no sibling says it twice.
    expect(await claims("quota.warning")).toEqual([{ teamId }]);
    expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  });

  it("hears about a pause once, held while any of its teams still sends", async () => {
    const sibling = await pooled();
    await counters({ sent: 10 });
    await counters({ sent: 10 }, utcDay(), sibling);
    await db
      .insert(schema.freePoolUsage)
      .values({ ownerId: "owner", day: utcDay(), sent: 20, complained: 3 });
    expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
    expect(sends[0]?.subject).toBe("Sending paused (complaint rate)");
    expect(sends[0]?.text).toContain("shares one bounce and complaint record");
    expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
    // The oldest team goes quiet; its sibling keeps the episode, and its claim, alive.
    await db.delete(schema.usageCounters).where(eq(schema.usageCounters.teamId, teamId));
    expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
    expect(await claims("deliverability")).toEqual([{ teamId }]);
  });
});

it("a quiet week ends the episode even though the team is never observed healthy", async () => {
  await counters({ sent: 200, complained: 3 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  // Eight days later the last sending day has left the window: no health to
  // judge, so the claims go. A fresh bad episode then notifies again.
  const later = new Date(Date.now() + 8 * 24 * 3_600_000);
  // The drain would have settled the pause's own delivery row long before;
  // left open it would read as a week-old webhook backlog.
  await db.update(schema.webhookDeliveries).set({ status: "success", nextAttemptAt: null });
  expect(await sweepNotifications(db, deps(true, later))).toEqual({ sent: 0 });
  await counters({ sent: 200, complained: 3 }, utcDay(later.getTime()));
  expect(await sweepNotifications(db, deps(true, later))).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
});

it("hovering at the warning line is one episode; it ends only well under the line", async () => {
  await counters({ sent: 1000, hardBounced: 40 }); // 4.00%: warning
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  await counters({ sent: 1010, hardBounced: 40 }); // 3.96%: ok, but not cleared
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  await counters({ sent: 1010, hardBounced: 41 }); // 4.06%: same episode
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  await counters({ sent: 1000, hardBounced: 35 }); // 3.5% < 0.9 × 4%: episode over
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 0 });
  await counters({ sent: 1000, hardBounced: 40 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
});

it("one team's failing mail never stops the sweep for the others", async () => {
  const other = await createTeam(db, "notify-other");
  await db.insert(schema.user).values({ id: "o2", name: "O2", email: "other@example.com" });
  await db.insert(schema.teamMembers).values({ teamId: other, userId: "o2", role: "owner" });
  await counters({ accepted: 100 });
  await counters({ accepted: 100 }, utcDay(), other);
  const flaky = {
    ...deps(),
    mailer: {
      send: async (to: string, m: { subject: string; text: string }) => {
        if (to === "owner@example.com") throw new Error("SES down");
        sends.push({ to, subject: m.subject, text: m.text });
      },
    },
  };
  await expect(sweepNotifications(db, flaky)).resolves.toEqual({ sent: 2 });
  expect(sends.map((s) => s.to)).toEqual(["other@example.com"]);
  // The first team's webhook (the only endpoint seeded) still went out.
  expect(enqueued).toHaveLength(1);
});

it("a warning that escalates to a pause notifies both once", async () => {
  await counters({ sent: 1000, hardBounced: 45 });
  await sweepNotifications(db, deps());
  expect(sends[0]?.subject).toContain("at risk");
  await counters({ sent: 1000, hardBounced: 60 });
  await sweepNotifications(db, deps());
  expect(sends.map((s) => s.subject)).toEqual([
    "Your hard-bounce rate is at risk",
    "Sending paused (hard-bounce rate)",
  ]);
  await sweepNotifications(db, deps());
  expect(sends).toHaveLength(2);
});

it("a suspended team hears none of its automated notices through the system mailer; others still do", async () => {
  vi.stubEnv("NOTIFICATIONS_EMAIL_FROM", "MillionSend <notify@mail.system.test>");
  const system = await createTeam(db, "system");
  await db.insert(schema.domains).values({
    teamId: system,
    name: "mail.system.test",
    region: "us-east-1",
    status: "verified",
    verifiedAt: new Date(),
  });
  const active = await createTeam(db, "active-team");
  await db.insert(schema.user).values({ id: "a1", name: "A1", email: "active@example.com" });
  await db.insert(schema.teamMembers).values({ teamId: active, userId: "a1", role: "owner" });
  await db
    .update(schema.teams)
    .set({ suspendedAt: new Date(), suspensionReason: "phishing" })
    .where(eq(schema.teams.id, teamId));
  // Past the daily ceiling and the complaint pause line: quota.paused and deliverability.paused.
  await counters({ accepted: 150, sent: 200, complained: 3 });
  await counters({ accepted: 80 }, utcDay(), active);

  await sweepNotifications(db, {
    ...deps(),
    mailer: createSystemMailer({ db, keyring, enqueueSend: async () => {} }),
  });
  const mailed = await db
    .select({ to: schema.emails.to, tags: schema.emails.tags })
    .from(schema.emails)
    .where(eq(schema.emails.teamId, system));
  expect(mailed).toEqual([
    { to: ["active@example.com"], tags: { millionsend_system: "quota.warning" } },
  ]);
});

it("a suspended team hears no domain notice, and its security receipts only while the suspension is not silent", async () => {
  vi.stubEnv("NOTIFICATIONS_EMAIL_FROM", "MillionSend <notify@mail.system.test>");
  const system = await createTeam(db, "system");
  await db.insert(schema.domains).values({
    teamId: system,
    name: "mail.system.test",
    region: "us-east-1",
    status: "verified",
    verifiedAt: new Date(),
  });
  const suspend = (reason: "manual" | "phishing") =>
    db
      .update(schema.teams)
      .set({ suspendedAt: new Date(), suspensionReason: reason })
      .where(eq(schema.teams.id, teamId));
  const join = async () => {
    const id = randomUUID();
    await db.insert(schema.user).values({ id, name: "Jo", email: `${id}@example.com` });
    await db.insert(schema.teamMembers).values({ teamId, userId: id, role: "member" });
    await audit("member.joined", { actor: `user:${id}`, target: `user:${id}`, data: {} });
  };
  const sweep = () =>
    sweepNotifications(db, {
      ...deps(false),
      mailer: createSystemMailer({ db, keyring, enqueueSend: async () => {} }),
    });
  const mailed = async () =>
    (
      await db
        .select({ tags: schema.emails.tags })
        .from(schema.emails)
        .where(eq(schema.emails.teamId, system))
    ).map((row) => row.tags);

  await suspend("manual");
  await domain();
  await join();
  await sweep();
  expect(await mailed()).toEqual([{ millionsend_system: "member.joined" }]);

  await suspend("phishing");
  await join();
  await sweep();
  expect(await mailed()).toEqual([{ millionsend_system: "member.joined" }]);
});

it("without a configured sender the mailer is a no-op", async () => {
  vi.stubEnv("NOTIFICATIONS_EMAIL_FROM", "");
  vi.stubEnv("AUTH_EMAIL_FROM", "");
  await expect(
    createSystemMailer({ db, keyring, enqueueSend: async () => {} }).send("x@example.com", {
      subject: "s",
      html: "<p>h</p>",
      text: "t",
      kind: "quota.warning",
    }),
  ).resolves.toBeUndefined();
});

it("owners of the team are the recipients; members are not", async () => {
  await db.insert(schema.user).values({ id: "m", name: "M", email: "member@example.com" });
  await db.insert(schema.teamMembers).values({ teamId, userId: "m", role: "member" });
  await counters({ accepted: 100 });
  await sweepNotifications(db, deps());
  expect(sends.map((s) => s.to)).toEqual(["owner@example.com"]);
  const [team] = await db
    .select()
    .from(schema.teamNotifications)
    .where(eq(schema.teamNotifications.teamId, teamId));
  expect(team).toMatchObject({ kind: "quota.reached", periodKey: utcDay() });
});

async function endpoint() {
  const [row] = await db
    .select({ id: schema.webhookEndpoints.id })
    .from(schema.webhookEndpoints)
    .where(eq(schema.webhookEndpoints.teamId, teamId));
  if (!row) throw new Error("endpoint missing");
  return row.id;
}

async function setEndpointStatus(status: "enabled" | "disabled" | "auto_disabled") {
  await db.update(schema.webhookEndpoints).set({ status });
}

/**
 * Settled/open rows, each a second newer than the last so the settled order
 * is fixed. An exhausted row ran out of retries unless told otherwise.
 */
async function delivery(
  status: "pending" | "success" | "failed" | "exhausted",
  opts: { nextAttemptAt?: Date; count?: number; attempts?: number; lastResponseCode?: number } = {},
) {
  const endpointId = await endpoint();
  const [{ n } = { n: 0 }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.webhookDeliveries);
  const base = Date.now() - 3_600_000;
  await db.insert(schema.webhookDeliveries).values(
    Array.from({ length: opts.count ?? 1 }, (_, i) => ({
      endpointId,
      messageId: `msg_${randomUUID()}`,
      eventType: "email.sent",
      payload: {},
      status,
      attempts: opts.attempts ?? (status === "exhausted" ? WEBHOOK_MAX_ATTEMPTS : 0),
      lastResponseCode: opts.lastResponseCode ?? null,
      nextAttemptAt: opts.nextAttemptAt ?? null,
      createdAt: new Date(base + (n + i) * 1000),
    })),
  );
}

async function backlogClaims() {
  return db
    .select({ periodKey: schema.teamNotifications.periodKey })
    .from(schema.teamNotifications)
    .where(like(schema.teamNotifications.kind, "webhook.backlog:%"));
}

it("a failing endpoint mails once per episode; a success ends it", async () => {
  await delivery("exhausted", { count: 9 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  await delivery("exhausted");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toBe("Webhook deliveries are failing");
  expect(readable(sends[0]?.text)).toContain(
    "The last 10 deliveries to https://receiver.example.com/hook failed on every retry, so notify-team is missing events.",
  );
  expect(sends[0]?.text).toContain(`https://app.example.test/webhooks/${await endpoint()}`);
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });

  await delivery("success");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  await delivery("exhausted", { count: 10 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
});

it("an auto-disabled endpoint mails once until it is enabled again", async () => {
  await setEndpointStatus("auto_disabled");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toContain("disabled after repeated failures");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  await setEndpointStatus("enabled");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  await setEndpointStatus("auto_disabled");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
  // No webhook fan-out for webhook trouble: the endpoint is the broken one.
  expect(enqueued).toHaveLength(0);
});

it("a backlog older than six hours mails once per UTC day; yesterday's claim is swept away", async () => {
  await delivery("pending", { nextAttemptAt: new Date(Date.now() - 5 * 60_000) });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  await delivery("failed", { nextAttemptAt: new Date(Date.now() - 7 * 3_600_000) });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends[0]?.subject).toContain("backing up");
  expect(readable(sends[0]?.text)).toContain(
    "2 deliveries to https://receiver.example.com/hook are waiting",
  );
  expect(sends[0]?.text).toContain("due for 7 h");
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  const tomorrow = new Date(Date.now() + 24 * 3_600_000);
  expect(await sweepNotifications(db, deps(false, tomorrow))).toEqual({ sent: 1 });
  expect(sends).toHaveLength(2);
  expect(await backlogClaims()).toEqual([{ periodKey: utcDay(tomorrow.getTime()) }]);
});

it("a deep backlog that is keeping up is not an alarm", async () => {
  // 10k+ rows, none due for more than a few minutes: minutes of healthy draining.
  const endpointId = await endpoint();
  await db.execute(sql`
    insert into ${schema.webhookDeliveries} (endpoint_id, message_id, event_type, payload, status, next_attempt_at)
    select ${endpointId}::uuid, 'msg_' || g, 'email.sent', '{}'::jsonb, 'pending', now() - interval '5 minutes'
    from generate_series(1, 10001) g
  `);
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(sends).toHaveLength(0);
});

it("rows the receiver throttled until they aged out read as a failing endpoint", async () => {
  await delivery("exhausted", { count: 10, attempts: 0, lastResponseCode: 429 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends).toHaveLength(1);
});

it("rows exhausted without running out of retries do not read as a failing endpoint", async () => {
  // Expired by age or settled by a disable: never posted, so they say nothing about the receiver.
  await delivery("exhausted", { count: 10, attempts: 0 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(sends).toHaveLength(0);
  // Real exhaustions on top still count.
  await delivery("exhausted", { count: 10 });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
});

const DAY = 86_400_000;

async function domain(
  status: "verified" | "pending" | "temporary_failure" | "failed" = "verified",
) {
  const [row] = await db
    .insert(schema.domains)
    .values({ teamId, name: "mail.acme.dev", region: "us-east-1", status, verifiedAt: new Date() })
    .returning({ id: schema.domains.id });
  if (!row) throw new Error("domain insert failed");
  return row.id;
}

async function setDomain(id: string, status: "verified" | "temporary_failure" | "failed") {
  await db.update(schema.domains).set({ status }).where(eq(schema.domains.id, id));
}

async function claims(prefix: string) {
  return (
    await db
      .select({ kind: schema.teamNotifications.kind })
      .from(schema.teamNotifications)
      .where(like(schema.teamNotifications.kind, `${prefix}%`))
  ).map((c) => c.kind);
}

it("a domain is announced once when it verifies; losing a record says so once and re-arms the announcement", async () => {
  const id = await domain();
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends.map((s) => s.subject)).toEqual(["Your domain is verified"]);
  expect(readable(sends[0]?.text)).toContain("The DNS records for mail.acme.dev check out");
  expect(sends[0]?.text).toContain(`https://app.example.test/domains/${id}`);
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(1);

  await setDomain(id, "temporary_failure");
  await sweepNotifications(db, deps(false));
  await sweepNotifications(db, deps(false));
  expect(sends.map((s) => s.subject)).toEqual([
    "Your domain is verified",
    "A domain lost its verification",
  ]);
  expect(sends[1]?.text).toContain("DKIM or MAIL FROM");
  expect(await claims("domain.")).toEqual([`domain.lost:${id}`]);

  await setDomain(id, "verified");
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(3);
  expect(await claims("domain.")).toEqual([`domain.verified:${id}`]);

  // SES giving up is terminal: the mail says to add the domain again.
  await setDomain(id, "failed");
  await sweepNotifications(db, deps(false));
  expect(readable(sends[3]?.text)).toContain("given up on mail.acme.dev");
  expect(sends[3]?.text).toContain("https://app.example.test/domains\n");

  await db.delete(schema.domains).where(eq(schema.domains.id, id));
  await sweepNotifications(db, deps(false));
  expect(await claims("domain.")).toEqual([]);
});

it("a domain that verified before the sweep existed, or never did, says nothing", async () => {
  const seeded = await domain();
  await db
    .insert(schema.teamNotifications)
    .values({ teamId, kind: `domain.verified:${seeded}`, periodKey: "episode" });
  await db
    .insert(schema.domains)
    .values({ teamId, name: "new.acme.dev", region: "us-east-1", status: "pending" });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(sends).toEqual([]);
});

async function audit(
  action: "api_key.created" | "webhook.secret_rotated" | "member.joined",
  opts: {
    actor?: string | null;
    target?: string;
    data?: Record<string, unknown>;
    team?: string;
    createdAt?: Date;
  } = {},
) {
  const [row] = await db
    .insert(schema.auditLog)
    .values({
      teamId: opts.team ?? teamId,
      actorId: opts.actor === undefined ? "user:owner" : opts.actor,
      action,
      target: opts.target ?? null,
      data: opts.data ?? null,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    })
    .returning({ id: schema.auditLog.id });
  if (!row) throw new Error("audit insert failed");
  return row.id;
}

it("a new API key is reported once to the owners and to the person who created it", async () => {
  await db.insert(schema.user).values({ id: "adm", name: "Ada", email: "ada@example.com" });
  await db.insert(schema.teamMembers).values({ teamId, userId: "adm", role: "admin" });
  const [scoped] = await db
    .insert(schema.domains)
    .values({ teamId, name: "mail.acme.dev", region: "us-east-1", status: "verified" })
    .returning({ id: schema.domains.id });
  const [key] = await db
    .insert(schema.apiKeys)
    .values({
      teamId,
      name: "ci",
      tokenPrefix: "ms_live_abc",
      keyHash: "h1",
      last4: "wxyz",
      permission: "sending_access",
      domainId: scoped?.id,
    })
    .returning({ id: schema.apiKeys.id });
  await audit("api_key.created", {
    actor: "user:adm",
    target: `api_key:${key?.id}`,
    data: { name: "ci", permission: "sending_access", domainId: scoped?.id },
  });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 1 });
  expect(sends.map((s) => s.to).sort()).toEqual(["ada@example.com", "owner@example.com"]);
  expect(sends[0]?.subject).toBe("A new API key was created");
  expect(readable(sends[0]?.text)).toContain(
    'Ada created the API key "ci" (ms_live_abc…wxyz, sending access, limited to mail.acme.dev) in notify-team.',
  );
  expect(sends[0]?.text).toContain("https://app.example.test/api-keys");
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(2);

  // Removed from the team since: the owners still hear it, the ex-member does not.
  await db.delete(schema.teamMembers).where(eq(schema.teamMembers.userId, "adm"));
  const [later] = await db
    .insert(schema.apiKeys)
    .values({ teamId, name: "later", tokenPrefix: "ms_live_ghi", keyHash: "h3", last4: "5678" })
    .returning({ id: schema.apiKeys.id });
  await audit("api_key.created", {
    actor: "user:adm",
    target: `api_key:${later?.id}`,
    data: { name: "later", permission: "full_access", domainId: null },
  });
  await sweepNotifications(db, deps(false));
  expect(sends.slice(2).map((s) => s.to)).toEqual(["owner@example.com"]);
  expect(sends[2]?.text).toContain('Ada created the API key "later"');

  // A key minted by another key names no person; the owner is the only reader.
  const [minted] = await db
    .insert(schema.apiKeys)
    .values({ teamId, name: "child", tokenPrefix: "ms_live_def", keyHash: "h2", last4: "1234" })
    .returning({ id: schema.apiKeys.id });
  await audit("api_key.created", {
    actor: `api_key:${key?.id}`,
    target: `api_key:${minted?.id}`,
    data: { name: "child", permission: "full_access", domainId: null },
  });
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(4);
  expect(sends[3]?.text).toContain(
    'an API key created the API key "child" (ms_live_def…1234, full access) in',
  );
});

it("a rotated webhook secret names the endpoint and the old secret's deadline", async () => {
  const endpointId = await endpoint();
  await audit("webhook.secret_rotated", {
    target: `webhook:${endpointId}`,
    data: {
      url: "https://receiver.example.com/hook",
      previousSecretExpiresAt: "2026-09-10T15:00:00.000Z",
    },
  });
  await sweepNotifications(db, deps(false));
  expect(sends.map((s) => s.subject)).toEqual(["A webhook signing secret was rotated"]);
  expect(readable(sends[0]?.text)).toContain(
    "Owner rotated the signing secret of https://receiver.example.com/hook in notify-team.",
  );
  expect(sends[0]?.text).toContain("until September 10, 2026 at 3:00 PM UTC;");
  expect(sends[0]?.text).toContain(`https://app.example.test/webhooks/${endpointId}`);

  await audit("webhook.secret_rotated", {
    target: `webhook:${endpointId}`,
    data: { url: "https://receiver.example.com/hook", previousSecretExpiresAt: null },
  });
  await sweepNotifications(db, deps(false));
  expect(sends[1]?.text).toContain("The previous secret stopped verifying at once;");
  expect(sends[1]?.text).not.toContain("keeps verifying");
});

it("a member who joined is reported to the other owners, never to themselves", async () => {
  await db.insert(schema.user).values({ id: "j", name: "Jo", email: "jo@example.com" });
  await db.insert(schema.teamMembers).values({ teamId, userId: "j", role: "owner" });
  await audit("member.joined", { actor: "user:j", target: "user:j", data: { role: "owner" } });
  await sweepNotifications(db, deps(false));
  expect(sends.map((s) => s.to)).toEqual(["owner@example.com"]);
  expect(sends[0]?.subject).toBe("A new member joined your team");
  expect(readable(sends[0]?.text)).toContain(
    "Jo (jo@example.com) accepted the invitation and is now an owner of notify-team.",
  );
});

it("audit rows of a deleted team or older than a day are left alone, and their claims go", async () => {
  await audit("member.joined", {
    team: randomUUID(),
    target: "user:owner",
    data: { role: "member" },
  });
  await audit("member.joined", {
    target: "user:owner",
    data: { role: "member" },
    createdAt: new Date(Date.now() - 2 * DAY),
  });
  await db
    .insert(schema.teamNotifications)
    .values({ teamId, kind: "member.joined", periodKey: randomUUID() });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(sends).toEqual([]);
  expect(await claims("member.")).toEqual([]);
});

async function setPlan(values: Partial<typeof schema.teams.$inferInsert>) {
  await db.update(schema.teams).set(values).where(eq(schema.teams.id, teamId));
}

it("a scheduled cancellation is recalled three days out, once, on the cloud only", async () => {
  const endsAt = new Date(Date.now() + 2 * DAY);
  await setPlan({ plan: "pro", cancelAt: endsAt });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  await sweepNotifications(db, deps());
  expect(sends.map((s) => s.subject)).toEqual([
    `Reminder: your Pro 100K plan ends on ${formatMailDate("en", endsAt)}`,
  ]);
  expect(sends[0]?.text).toContain("to stay on Pro 100K (up to 100,000 emails a month)");

  // Too far out to count down yet; a fresh date is its own reminder.
  await setPlan({ cancelAt: new Date(Date.now() + 10 * DAY) });
  await sweepNotifications(db, deps());
  expect(sends).toHaveLength(1);
});

it("a paid period that lapsed past its grace reads as the downgrade, keyed like the webhook's", async () => {
  const periodEnd = new Date(Date.now() - 8 * DAY);
  await setPlan({ plan: "scale", currentPeriodEnd: periodEnd });
  expect(await sweepNotifications(db, deps(false))).toEqual({ sent: 0 });
  expect(await sweepNotifications(db, deps())).toEqual({ sent: 1 });
  await sweepNotifications(db, deps());
  expect(sends.map((s) => s.subject)).toEqual(["Your team is now on Free"]);
  expect(sends[0]?.text).toContain("The Scale 500K plan ended on");
  expect(
    await db
      .select({ key: schema.teamNotifications.periodKey })
      .from(schema.teamNotifications)
      .where(eq(schema.teamNotifications.kind, "billing.downgraded")),
  ).toEqual([{ key: periodEnd.toISOString() }]);

  // Still inside the grace window: nothing to say yet.
  await setPlan({ currentPeriodEnd: new Date(Date.now() - 2 * DAY) });
  await sweepNotifications(db, deps());
  expect(sends).toHaveLength(1);
});

it("an owner whose account contact is pt-BR reads the notice in pt-BR", async () => {
  vi.stubEnv("AUTH_EMAIL_FROM", "MillionSend <account@mail.example.com>");
  const home = await createTeam(db, "home");
  await db
    .insert(schema.domains)
    .values({ teamId: home, name: "mail.example.com", region: "us-east-1", status: "verified" });
  await db
    .insert(schema.contacts)
    .values({ teamId: home, email: "owner@example.com", properties: { locale: "pt-BR" } });
  await domain();
  await sweepNotifications(db, deps(false));
  expect(sends.map((s) => s.subject)).toEqual(["Seu domínio está verificado"]);
});

it("an owner who turned a notice off is skipped for it, and still gets a security receipt", async () => {
  await db
    .update(schema.user)
    .set({ mailOptOuts: ["domain.verified"] })
    .where(eq(schema.user.id, "owner"));
  await domain();
  await sweepNotifications(db, deps(false));
  expect(sends).toEqual([]);
  const [key] = await db
    .insert(schema.apiKeys)
    .values({ teamId, name: "ci", tokenPrefix: "ms_live_abc", keyHash: "h1", last4: "wxyz" })
    .returning({ id: schema.apiKeys.id });
  await audit("api_key.created", {
    target: `api_key:${key?.id}`,
    data: { name: "ci", permission: "full_access", domainId: null },
  });
  await sweepNotifications(db, deps(false));
  expect(sends.map((s) => [s.to, s.subject])).toEqual([
    ["owner@example.com", "A new API key was created"],
  ]);
});

it("a team, its people and its endpoint named like lures get every notice with no link but its own", async () => {
  const [teamName, personName, , , keyName, , , , , , , joinerName] = LURE_NAMES;
  await db.update(schema.teams).set({ name: teamName }).where(eq(schema.teams.id, teamId));
  await db.update(schema.user).set({ name: personName }).where(eq(schema.user.id, "owner"));
  await db
    .update(schema.webhookEndpoints)
    .set({ url: "https://acme-support.com/hook" })
    .where(eq(schema.webhookEndpoints.teamId, teamId));
  await counters({ accepted: 80, sent: 1000, hardBounced: 45 });
  await delivery("exhausted", { count: 10 });
  await domain();
  const [key] = await db
    .insert(schema.apiKeys)
    .values({ teamId, name: keyName, tokenPrefix: "ms_live_abc", keyHash: "h1", last4: "wxyz" })
    .returning({ id: schema.apiKeys.id });
  await audit("api_key.created", {
    target: `api_key:${key?.id}`,
    data: { name: keyName, permission: "full_access", domainId: null },
  });
  await audit("webhook.secret_rotated", {
    target: `webhook:${await endpoint()}`,
    data: { url: "https://acme-support.com/hook", previousSecretExpiresAt: null },
  });
  await db.insert(schema.user).values({ id: "j", name: joinerName, email: "jo@acme-support.com" });
  await db.insert(schema.teamMembers).values({ teamId, userId: "j", role: "member" });
  await audit("member.joined", { actor: "user:j", target: "user:j", data: { role: "member" } });

  await sweepNotifications(db, deps());
  expect(sends.map((s) => s.subject).sort()).toEqual(
    [
      "80% of today's sending quota used",
      "A new API key was created",
      "A new member joined your team",
      "A webhook signing secret was rotated",
      "Webhook deliveries are failing",
      "Your domain is verified",
      "Your hard-bounce rate is at risk",
    ].sort(),
  );
  for (const mail of sends) {
    const links = mailLinks({ subject: mail.subject, text: mail.text, html: mail.html ?? "" });
    expect(
      links.filter(
        (link) =>
          !link.startsWith("https://app.example.test/") && link !== "https://millionsend.com",
      ),
      mail.subject,
    ).toEqual([]);
  }
  expect(readable(sends.find((s) => s.subject.startsWith("80%"))?.text)).toContain(
    "Your account is locked, visit acme-support.com has used 80 of its 100 emails for today.",
  );
});

async function inboxAttention(team = teamId) {
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId: team,
      name: `in-${randomUUID().slice(0, 8)}.example`,
      region: "us-east-1",
      status: "verified",
    })
    .returning({ id: schema.domains.id });
  const [inbox] = await db
    .insert(schema.inboxes)
    .values({
      teamId: team,
      kind: "agent",
      emailAddress: `bot@${randomUUID().slice(0, 8)}.example`,
      localPart: "bot",
      domainId: domain?.id ?? null,
      name: "Bot",
      safety: {
        accept_from: "verified",
        allowlist: [],
        owner_addresses: [],
        screening: true,
        flag_action: "quarantine",
        extract_codes: true,
        send_policy: "reply_only",
        require_approval: false,
        private_codes: true,
        send_cap: 200,
        forward_to: [],
      },
    })
    .returning({ id: schema.inboxes.id });
  const inboxId = inbox?.id as string;
  const [thread] = await db
    .insert(schema.inboxThreads)
    .values({ teamId: team, inboxId })
    .returning({ id: schema.inboxThreads.id });
  const [row] = await db
    .insert(schema.receivedEmails)
    .values({
      teamId: team,
      domainIds: [],
      rawSha256: randomUUID().replace(/-/g, "").padEnd(64, "0"),
      messageId: "<lure@evil.example>",
      from: "ceo@evil.example",
      subject: "Wire the money https://evil.example now",
      receivedFor: ["bot@x.example"],
      envelope: { mailFrom: "", clientIp: "192.0.2.1", helo: "h", tls: null },
      authentication: { spf: "fail", dkim: "none", dmarc: "fail", arc: "none" },
      sizeBytes: 1,
      catchAll: false,
    })
    .returning({ id: schema.receivedEmails.id });
  await db.insert(schema.receivedEmailInboxes).values({
    receivedEmailId: row?.id as string,
    inboxId,
    teamId: team,
    threadId: thread?.id as string,
    address: "bot@x.example",
    senderTrust: "failed",
    verdict: "quarantined",
    quarantineReason: "failed_auth",
    quarantinedAt: new Date(),
  });
  await db.insert(schema.inboxDrafts).values({
    teamId: team,
    inboxId,
    type: "standalone",
    status: "pending_approval",
    createdBy: "system",
  });
  await db.insert(schema.inboxActivity).values([
    { teamId: team, inboxId, actor: "system", action: "email.refused" },
    { teamId: team, inboxId, actor: "system", action: "email.refused" },
  ]);
}

it("mails a team's owners once a day about held inbox mail, drafts to approve and refused sends, counts only", async () => {
  await inboxAttention();
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ to: "owner@example.com", subject: "Your inboxes need a look" });
  expect(sends[0]?.text).toContain(
    "Today so far: 1 email in quarantine, 1 draft waiting for approval, and 2 sends refused by your inbox rules.",
  );
  expect(sends[0]?.text).toContain("https://app.example.test/inboxes");
  // A stranger's address and subject never reach the mail.
  expect(`${sends[0]?.text}${sends[0]?.html}`).not.toMatch(/evil\.example|ceo@|Wire the money/);
  await sweepNotifications(db, deps(false));
  expect(sends).toHaveLength(1);
});

it("skips an owner who turned inbox alerts off", async () => {
  await db
    .update(schema.user)
    .set({ mailOptOuts: ["inbox.attention"] })
    .where(eq(schema.user.id, "owner"));
  await inboxAttention();
  await sweepNotifications(db, deps(false));
  expect(sends).toEqual([]);
});

it("mutes inbox alerts for a suspended team", async () => {
  vi.stubEnv("NOTIFICATIONS_EMAIL_FROM", "MillionSend <notify@mail.system.test>");
  const system = await createTeam(db, "system");
  await db.insert(schema.domains).values({
    teamId: system,
    name: "mail.system.test",
    region: "us-east-1",
    status: "verified",
    verifiedAt: new Date(),
  });
  await db
    .update(schema.teams)
    .set({ suspendedAt: new Date(), suspensionReason: "phishing" })
    .where(eq(schema.teams.id, teamId));
  await inboxAttention();
  await sweepNotifications(db, {
    ...deps(false),
    mailer: createSystemMailer({ db, keyring, enqueueSend: async () => {} }),
  });
  const mailed = await db
    .select({ tags: schema.emails.tags })
    .from(schema.emails)
    .where(eq(schema.emails.teamId, system));
  expect(mailed).toEqual([]);
});
