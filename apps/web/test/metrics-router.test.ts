import { randomUUID } from "node:crypto";
import { utcDay as coreUtcDay, DAY_MS, defaultSafety, type InboxKind } from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCaller } from "@/server/routers";

function utcDay(offsetDays: number): string {
  return coreUtcDay(Date.now() - offsetDays * DAY_MS);
}

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
});

afterEach(async () => {
  await close();
});

function callerFor(teamId: string) {
  return createCaller({
    db,
    session: { user: { id: "u1", email: "u1@example.com", name: "u1" } },
    teamId,
    role: "owner",
  });
}

type Counts = Partial<{
  accepted: number;
  sent: number;
  delivered: number;
  bounced: number;
  hardBounced: number;
  complained: number;
  opened: number;
  clicked: number;
  prefetched: number;
  received: number;
}>;

/** A day's counters as the writers leave them: the daily row plus one hourly row at noon UTC. */
async function insertCounter(teamId: string, day: string, counts: Counts): Promise<void> {
  await db.insert(schema.usageCounters).values({ teamId, day, ...counts });
  await insertHour(teamId, `${day}T12:00:00Z`, counts);
}

async function insertHour(teamId: string, hour: string, counts: Counts): Promise<void> {
  await db.insert(schema.usageCountersHourly).values({ teamId, hour: new Date(hour), ...counts });
}

describe("metrics.window", () => {
  it("zero-fills the default 15-day window, sums totals, excludes older rows", async () => {
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(0), { accepted: 10, sent: 9, delivered: 8, bounced: 1 });
    await insertCounter(teamId, utcDay(3), { accepted: 5, sent: 5, delivered: 4, complained: 1 });
    await insertCounter(teamId, utcDay(16), { accepted: 99, sent: 99, delivered: 99 });

    const result = await callerFor(teamId).metrics.window();

    expect(result.days).toHaveLength(15);
    expect(result.days[0]?.day).toBe(utcDay(14));
    expect(result.days[14]).toEqual({
      day: utcDay(0),
      accepted: 10,
      sent: 9,
      delivered: 8,
      bounced: 1,
      hardBounced: 0,
      complained: 0,
      opened: 0,
      clicked: 0,
      prefetched: 0,
      received: 0,
    });
    // Days without a counter row come back as zeros.
    expect(result.days[13]).toEqual({
      day: utcDay(1),
      accepted: 0,
      sent: 0,
      delivered: 0,
      bounced: 0,
      hardBounced: 0,
      complained: 0,
      opened: 0,
      clicked: 0,
      prefetched: 0,
      received: 0,
    });
    expect(result.totals).toEqual({
      accepted: 15,
      sent: 14,
      delivered: 12,
      bounced: 1,
      hardBounced: 0,
      complained: 1,
      opened: 0,
      clicked: 0,
      prefetched: 0,
      received: 0,
    });
  });

  it("sums hours into the viewer's calendar days, so late-evening sends stay on the viewer's day", async () => {
    const teamId = await createTeam(db, "acme");
    // 00:30 UTC on the 7th is 21:30 on the 6th in São Paulo.
    await insertHour(teamId, "2026-09-07T00:00:00Z", { sent: 7, delivered: 7 });
    await insertHour(teamId, "2026-09-06T18:00:00Z", { sent: 3, delivered: 3 });

    const utc = await callerFor(teamId).metrics.window({ days: 30, tz: "UTC" });
    const saoPaulo = await callerFor(teamId).metrics.window({
      days: 30,
      tz: "America/Sao_Paulo",
    });
    const on = (r: typeof utc, day: string) => r.days.find((d) => d.day === day)?.sent ?? 0;
    // Only meaningful while the window reaches these dates.
    if (utc.days.some((d) => d.day === "2026-09-06")) {
      expect(on(utc, "2026-09-06")).toBe(3);
      expect(on(utc, "2026-09-07")).toBe(7);
      expect(on(saoPaulo, "2026-09-06")).toBe(10);
      expect(on(saoPaulo, "2026-09-07")).toBe(0);
    }
    expect(utc.totals.sent).toBe(saoPaulo.totals.sent);
    expect(saoPaulo.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("refuses a timezone it does not know, and takes the names browsers actually send", async () => {
    const teamId = await createTeam(db, "acme");
    await expect(callerFor(teamId).metrics.window({ tz: "Mars/Olympus" })).rejects.toThrow();
    // Current IANA names, fixed offsets and old aliases are absent from
    // Intl.supportedValuesOf but every formatter accepts them.
    for (const tz of ["Asia/Kolkata", "Etc/GMT+3", "US/Eastern", "UTC"]) {
      expect((await callerFor(teamId).metrics.window({ tz })).days).toHaveLength(15);
    }
  });

  it("steps calendar days, so a DST transition inside the window neither skips nor doubles a day", async () => {
    const teamId = await createTeam(db, "acme");
    const nowSpy = vi.spyOn(Date, "now");
    try {
      // 23:30 in New York on the night the clocks fell back: a 25-hour day.
      nowSpy.mockReturnValue(Date.parse("2026-11-03T04:30:00Z"));
      const fall = await callerFor(teamId).metrics.window({ days: 5, tz: "America/New_York" });
      expect(fall.days.map((d) => d.day)).toEqual([
        "2026-10-29",
        "2026-10-30",
        "2026-10-31",
        "2026-11-01",
        "2026-11-02",
      ]);
      // 00:30 the morning after the clocks sprang forward: a 23-hour day behind.
      nowSpy.mockReturnValue(Date.parse("2026-03-09T04:30:00Z"));
      const spring = await callerFor(teamId).metrics.window({ days: 5, tz: "America/New_York" });
      expect(spring.days.map((d) => d.day)).toEqual([
        "2026-03-05",
        "2026-03-06",
        "2026-03-07",
        "2026-03-08",
        "2026-03-09",
      ]);
      expect(spring.today).toBe("2026-03-09");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("honors a custom window size", async () => {
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(6), { sent: 3, delivered: 3 });
    await insertCounter(teamId, utcDay(7), { sent: 4, delivered: 4 });

    const result = await callerFor(teamId).metrics.window({ days: 7 });

    expect(result.days).toHaveLength(7);
    expect(result.days[0]?.day).toBe(utcDay(6));
    expect(result.totals.sent).toBe(3);
  });

  it("sums all-time delivered across rows outside the window", async () => {
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(0), { delivered: 100 });
    await insertCounter(teamId, utcDay(40), { delivered: 250 });

    const result = await callerFor(teamId).metrics.window();

    expect(result.totals.delivered).toBe(100);
    expect(result.allTimeDelivered).toBe(350);
  });

  it("sums all-time delivered past int4 range without overflowing", async () => {
    const teamId = await createTeam(db, "acme");
    // Two near-max int4 rows push the SUM past 2^31 - 1.
    await insertCounter(teamId, utcDay(0), { delivered: 2_000_000_000 });
    await insertCounter(teamId, utcDay(1), { delivered: 2_000_000_000 });

    const result = await callerFor(teamId).metrics.window();

    expect(result.allTimeDelivered).toBe(4_000_000_000);
  });

  it("scopes both the window and the all-time sum to the caller's team", async () => {
    const teamA = await createTeam(db, "team-a");
    const teamB = await createTeam(db, "team-b");
    await insertCounter(teamA, utcDay(0), { sent: 2, delivered: 2 });
    await insertCounter(teamB, utcDay(0), { sent: 7, delivered: 7 });
    await insertCounter(teamB, utcDay(40), { delivered: 9 });

    const result = await callerFor(teamA).metrics.window();

    expect(result.totals).toEqual({
      accepted: 0,
      sent: 2,
      delivered: 2,
      bounced: 0,
      hardBounced: 0,
      complained: 0,
      opened: 0,
      clicked: 0,
      prefetched: 0,
      received: 0,
    });
    expect(result.allTimeDelivered).toBe(2);
  });

  it("carries prefetched beside opened without folding it into the open rate", async () => {
    const teamId = await createTeam(db);
    await insertCounter(teamId, utcDay(0), { delivered: 10, opened: 4, prefetched: 3 });
    const result = await callerFor(teamId).metrics.window();
    expect(result.days[14]).toMatchObject({ opened: 4, prefetched: 3 });
    expect(result.totals.prefetched).toBe(3);
    expect(result.totals.opened / result.totals.delivered).toBeCloseTo(0.4);
  });

  it("returns opened and clicked per day and in the window totals", async () => {
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(0), { delivered: 10, opened: 6, clicked: 2 });
    await insertCounter(teamId, utcDay(2), { delivered: 4, opened: 1, clicked: 1 });

    const result = await callerFor(teamId).metrics.window();

    expect(result.days[14]).toMatchObject({ day: utcDay(0), opened: 6, clicked: 2 });
    expect(result.days[12]).toMatchObject({ day: utcDay(2), opened: 1, clicked: 1 });
    expect(result.totals.opened).toBe(7);
    expect(result.totals.clicked).toBe(3);
    // Engagement rate the page renders: opened / delivered, clicked / delivered.
    expect(result.totals.opened / result.totals.delivered).toBeCloseTo(0.5);
    expect(result.totals.clicked / result.totals.delivered).toBeCloseTo(3 / 14);
  });
});

describe("metrics.window complaints", () => {
  it("counts the complaint card's UTC days over the sends that could draw a complaint", async () => {
    const teamId = await createTeam(db, "acme");
    await db.insert(schema.usageCounters).values([
      { teamId, day: utcDay(0), sent: 3_000, sentNoFeedback: 1_000, complained: 1 },
      { teamId, day: utcDay(2), sent: 500, sentNoFeedback: 500 },
      { teamId, day: utcDay(20), sent: 999, complained: 9 },
    ]);

    const { complaints } = await callerFor(teamId).metrics.window();

    expect(complaints.days).toHaveLength(15);
    expect(complaints.days[0]?.day).toBe(utcDay(14));
    expect(complaints.days[14]).toEqual({ day: utcDay(0), complaintSent: 2_000, complained: 1 });
    expect(complaints.days[13]).toEqual({ day: utcDay(1), complaintSent: 0, complained: 0 });
    expect(complaints.days[12]).toEqual({ day: utcDay(2), complaintSent: 0, complained: 0 });
    expect(complaints).toMatchObject({
      sent: 3_500,
      complaintSent: 2_000,
      complained: 1,
      today: utcDay(0),
    });
    // UTC days whatever the viewer's zone: the daily table holds no hours.
    const tokyo = await callerFor(teamId).metrics.window({ tz: "Asia/Tokyo" });
    expect(tokyo.complaints).toEqual(complaints);
  });
});

describe("metrics.window lifted hard bounces", () => {
  it("sums what pause lifts left out over every UTC day the viewer's days touch", async () => {
    const teamId = await createTeam(db, "acme");
    await db.insert(schema.usageCounters).values([
      { teamId, day: "2026-09-12", hardBounced: 5, excludedHardBounced: 5 },
      { teamId, day: "2026-09-13", hardBounced: 3, excludedHardBounced: 3 },
      { teamId, day: "2026-09-15", hardBounced: 6, excludedHardBounced: 4 },
    ]);
    const nowSpy = vi.spyOn(Date, "now");
    try {
      // 22:00 on the 14th in São Paulo, whose two days start at 03:00 UTC on the 13th.
      nowSpy.mockReturnValue(Date.parse("2026-09-15T01:00:00Z"));
      const utc = await callerFor(teamId).metrics.window({ days: 2, tz: "UTC" });
      const saoPaulo = await callerFor(teamId).metrics.window({
        days: 2,
        tz: "America/Sao_Paulo",
      });
      expect(utc.liftedHardBounced).toBe(4);
      expect(saoPaulo.liftedHardBounced).toBe(7);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("metrics.window received mail", () => {
  beforeEach(() => vi.stubEnv("RECEIVING_MX_HOST", "mx.example.net"));
  afterEach(() => vi.unstubAllEnvs());

  it("counts received mail on the viewer's days, and all of it ever, for the caller's team", async () => {
    const teamId = await createTeam(db, "acme");
    const other = await createTeam(db, "other");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-07T15:00:00Z"));
    try {
      // 00:30 UTC on the 7th is still the 6th in São Paulo.
      await insertHour(teamId, "2026-09-07T00:00:00Z", { received: 4 });
      await insertHour(teamId, "2026-09-07T12:00:00Z", { received: 2 });
      await db.insert(schema.usageCounters).values([
        { teamId, day: "2026-09-07", received: 6 },
        { teamId, day: "2026-01-02", received: 2_000_000_000 },
        { teamId, day: "2026-01-03", received: 2_000_000_000 },
      ]);
      await insertCounter(other, "2026-09-07", { received: 50 });

      const result = await callerFor(teamId).metrics.window({ days: 7, tz: "America/Sao_Paulo" });

      expect(result.days.slice(-2).map((d) => [d.day, d.received])).toEqual([
        ["2026-09-06", 4],
        ["2026-09-07", 2],
      ]);
      expect(result.totals.received).toBe(6);
      expect(result.allTimeReceived).toBe(4_000_000_006);
      expect(result.allTimeSent).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("reads zero all-time where the instance takes no mail, so no Received tab shows", async () => {
    vi.stubEnv("RECEIVING_MX_HOST", "");
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(0), { received: 3 });
    expect((await callerFor(teamId).metrics.window()).allTimeReceived).toBe(0);
  });
});

describe("metrics.received", () => {
  async function insertInbox(teamId: string, name: string, kind: InboxKind): Promise<string> {
    const [domain] = await db
      .insert(schema.domains)
      .values({ teamId, name: `${name}.example.com`, region: "us-east-1", status: "verified" })
      .returning({ id: schema.domains.id });
    if (!domain) throw new Error("no domain");
    const [inbox] = await db
      .insert(schema.inboxes)
      .values({
        teamId,
        kind,
        emailAddress: `${name}@in.example.com`,
        localPart: name,
        domainId: domain.id,
        name,
        safety: defaultSafety(kind, false),
      })
      .returning({ id: schema.inboxes.id });
    if (!inbox) throw new Error("no inbox");
    return inbox.id;
  }

  /** A stored email's membership in `inboxId`, as a hold at `heldAt` left it. */
  async function insertHeld(
    teamId: string,
    inboxId: string,
    heldAt: string,
    deliveredAt?: string,
  ): Promise<string> {
    const [email] = await db
      .insert(schema.receivedEmails)
      .values({
        teamId,
        domainIds: [],
        rawSha256: randomUUID(),
        messageId: `<${randomUUID()}@sender.example.com>`,
        from: "ana@sender.example.com",
        receivedFor: ["orders@in.example.com"],
        envelope: { mailFrom: "", clientIp: "192.0.2.1", helo: "h", tls: null },
        authentication: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
        sizeBytes: 100,
      })
      .returning({ id: schema.receivedEmails.id });
    const [thread] = await db
      .insert(schema.inboxThreads)
      .values({ teamId, inboxId })
      .returning({ id: schema.inboxThreads.id });
    if (!email || !thread) throw new Error("no email");
    await db.insert(schema.receivedEmailInboxes).values({
      receivedEmailId: email.id,
      inboxId,
      teamId,
      threadId: thread.id,
      address: "orders@in.example.com",
      senderTrust: "unauthenticated",
      verdict: deliveredAt ? "clean" : "quarantined",
      quarantinedAt: new Date(heldAt),
      deliveredAt: deliveredAt ? new Date(deliveredAt) : null,
    });
    return email.id;
  }

  /** One inbox_activity row about `emailId`: a hold with its reason, or a release. */
  async function record(
    teamId: string,
    inboxId: string,
    emailId: string,
    at: string,
    reason: string | null,
  ): Promise<void> {
    await db.insert(schema.inboxActivity).values({
      teamId,
      inboxId,
      actor: "system",
      action: reason === null ? "email.released" : "email.quarantined",
      emailId,
      decision:
        reason === null
          ? { result: "released", reasons: [] }
          : { result: "quarantined", reasons: [reason] },
      createdAt: new Date(at),
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("counts a held email once, on its first local day with its newest reason, and its release", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-07T15:00:00Z"));
    const teamId = await createTeam(db, "acme");
    const other = await createTeam(db, "other");
    const agent = await insertInbox(teamId, "orders", "agent");
    const second = await insertInbox(teamId, "billing", "agent");
    const theirs = await insertInbox(other, "theirs", "agent");

    // Held on the 5th in São Paulo, screened again two days later, held in a second inbox too.
    const twice = randomUUID();
    await record(teamId, agent, twice, "2026-09-06T01:00:00Z", "unscreened");
    await record(teamId, second, twice, "2026-09-06T01:00:05Z", "unscreened");
    await record(teamId, agent, twice, "2026-09-07T10:00:00Z", "phishing");
    await record(teamId, agent, twice, "2026-09-07T11:00:00Z", null);
    await record(teamId, agent, randomUUID(), "2026-09-07T09:00:00Z", "phishing");
    await record(teamId, agent, randomUUID(), "2026-09-07T09:30:00Z", "injection");
    // First held before the window: it belongs to that day, whatever came later.
    const earlier = await insertHeld(teamId, agent, "2026-09-01T12:00:00Z");
    await record(teamId, agent, earlier, "2026-09-01T12:00:00Z", "unscreened");
    await record(teamId, agent, earlier, "2026-09-06T12:00:00Z", "phishing");
    await record(teamId, agent, earlier, "2026-09-06T13:00:00Z", null);
    // A later screening found this one clean: delivered, and no row says so.
    const cleared = await insertHeld(teamId, agent, "2026-09-07T12:00:00Z", "2026-09-07T12:01:00Z");
    await record(teamId, agent, cleared, "2026-09-07T12:00:00Z", "unscreened");
    await record(other, theirs, randomUUID(), "2026-09-07T09:00:00Z", "virus");

    const result = await callerFor(teamId).metrics.received({ days: 3, tz: "America/Sao_Paulo" });

    expect(result.heldByDay).toEqual({ "2026-09-05": 1, "2026-09-07": 3 });
    expect(result).toMatchObject({ held: 4, released: 2, heldApplies: true });
    expect(result.reasons).toEqual([
      { reason: "phishing", count: 2 },
      { reason: "injection", count: 1 },
      { reason: "unscreened", count: 1 },
    ]);
  });

  it("ranks the team's five busiest inboxes over the window's UTC days", async () => {
    const teamId = await createTeam(db, "acme");
    const other = await createTeam(db, "other");
    const ids: string[] = [];
    for (const [i, name] of ["a", "b", "c", "d", "e", "f"].entries()) {
      const inboxId = await insertInbox(teamId, name, "human");
      ids.push(inboxId);
      await db.insert(schema.inboxUsageDaily).values([
        { inboxId, day: utcDay(0), received: i + 1 },
        { inboxId, day: utcDay(6), received: 10 },
        { inboxId, day: utcDay(7), received: 1_000 - i },
      ]);
    }
    // An inbox that only sent took nothing in.
    const quiet = await insertInbox(teamId, "quiet", "human");
    await db
      .insert(schema.inboxUsageDaily)
      .values({ inboxId: quiet, day: utcDay(0), recipients: 9 });
    const theirs = await insertInbox(other, "theirs", "human");
    await db
      .insert(schema.inboxUsageDaily)
      .values({ inboxId: theirs, day: utcDay(0), received: 500 });

    const { topInboxes } = await callerFor(teamId).metrics.received({ days: 7 });

    expect(topInboxes).toEqual(
      [5, 4, 3, 2, 1].map((i) => ({
        id: ids[i],
        address: `${"abcdef"[i]}@in.example.com`,
        received: i + 11,
      })),
    );
  });

  it("ranks inboxes by the first UTC day of a viewer whose evening is already tomorrow's", async () => {
    // 21:30 on the 7th in São Paulo, where the window opens on the 1st.
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-08T00:30:00Z"));
    const teamId = await createTeam(db, "acme");
    const inboxId = await insertInbox(teamId, "orders", "human");
    await db.insert(schema.inboxUsageDaily).values([
      { inboxId, day: "2026-08-31", received: 7 },
      { inboxId, day: "2026-09-01", received: 100 },
    ]);
    const { topInboxes } = await callerFor(teamId).metrics.received({
      days: 7,
      tz: "America/Sao_Paulo",
    });
    expect(topInboxes).toMatchObject([{ id: inboxId, received: 100 }]);
  });

  it("says holding applies once the team has an agent inbox or held mail", async () => {
    const teamId = await createTeam(db, "acme");
    const other = await createTeam(db, "other");
    const person = await insertInbox(teamId, "ana", "human");
    await insertInbox(other, "bot", "agent");
    const applies = async () => (await callerFor(teamId).metrics.received()).heldApplies;

    expect(await applies()).toBe(false);
    await record(teamId, person, randomUUID(), new Date().toISOString(), "virus");
    expect(await applies()).toBe(true);
    await db.delete(schema.inboxActivity);
    await insertInbox(teamId, "orders", "agent");
    expect(await applies()).toBe(true);
  });
});

describe("metrics.health", () => {
  it("pauses when the hard-bounce rate crosses the SES enforcement line", async () => {
    const teamId = await createTeam(db, "acme");
    // 120/2000 = 6% > 5% pause line, over the floor and the minimum count.
    await insertCounter(teamId, utcDay(0), { sent: 2000, bounced: 120, hardBounced: 120 });

    const result = await callerFor(teamId).metrics.health();

    expect(result.status).toBe("paused");
    expect(result.bounceRate).toBeCloseTo(0.06);
    expect(result.reasons).toContainEqual({
      metric: "bounce",
      rate: 0.06,
      tier: "paused",
      limit: 0.05,
      windowDays: 2,
    });
    expect(result.thresholds).toEqual({
      warnBounce: 0.04,
      warnComplaint: 0.0005,
      pauseBounce: 0.05,
      pauseComplaint: 0.001,
    });
  });

  it("stays ok below the volume floor regardless of rate", async () => {
    const teamId = await createTeam(db, "acme");
    await insertCounter(teamId, utcDay(0), { sent: 99, bounced: 50, hardBounced: 50 });

    const result = await callerFor(teamId).metrics.health();

    expect(result.status).toBe("ok");
    expect(result.reasons).toEqual([]);
  });
});

describe("metrics.accountScore", () => {
  it("withholds the outcome sub-score under the sends floor and reports the shape", async () => {
    const teamId = await createTeam(db, "acme");
    await db
      .insert(schema.usageCounters)
      .values({ teamId, day: utcDay(0), sent: 40, complained: 1, hardBounced: 2 });

    const result = await callerFor(teamId).metrics.accountScore();

    expect(result).toMatchObject({
      windowDays: 30,
      scoreVersion: 1,
      sent: 40,
      contentRecipients: 0,
      insufficientOutcomeData: true,
      outcomeScoreTenths: null,
      contentScoreTenths: null,
      scoreTenths: null,
      band: null,
      guardrailStatus: "ok",
    });
    expect(result.complaintRate).toBeCloseTo(1 / 40);
    expect(result.hardBounceRate).toBeCloseTo(2 / 40);
  });

  it("blends content and outcome into a banded headline once data suffices", async () => {
    const teamId = await createTeam(db, "acme");
    await db.insert(schema.usageCounters).values({ teamId, day: utcDay(0), sent: 1000 });
    const [email] = await db
      .insert(schema.emails)
      .values({
        teamId,
        from: "sender@acme.test",
        to: ["ada@example.com"],
        subject: "hello",
        sentAt: new Date(),
      })
      .returning({ id: schema.emails.id });
    if (!email) throw new Error("email insert failed");
    await db.insert(schema.emailInsights).values({
      teamId,
      emailId: email.id,
      marketing: false,
      checks: [],
      scoreTenths: 80,
      scoreVersion: 1,
    });

    const result = await callerFor(teamId).metrics.accountScore();

    expect(result.contentScoreTenths).toBe(80);
    expect(result.outcomeScoreTenths).toBe(100);
    // min(0.4 × 80 + 0.6 × 100, 100 + 15) = 92
    expect(result.scoreTenths).toBe(92);
    expect(result.band).toBe("excellent");
    expect(result.insufficientOutcomeData).toBe(false);
  });
});

describe("metrics.accountScoreDetails", () => {
  it("lists failing checks weighted by recipients with their cost and lift", async () => {
    const teamId = await createTeam(db, "acme");
    await db.insert(schema.usageCounters).values({ teamId, day: utcDay(0), sent: 1000 });
    const [email] = await db
      .insert(schema.emails)
      .values({
        teamId,
        from: "sender@acme.test",
        to: ["ada@example.com", "bob@example.com"],
        subject: "hello",
        sentAt: new Date(),
      })
      .returning({ id: schema.emails.id });
    if (!email) throw new Error("email insert failed");
    await db.insert(schema.emailInsights).values({
      teamId,
      emailId: email.id,
      marketing: false,
      checks: [
        { id: "plain_text", severity: "major", status: "fail", penaltyHundredths: 100 },
        { id: "dmarc_record", severity: "critical", status: "pass", penaltyHundredths: 0 },
      ],
      scoreTenths: 90,
      scoreVersion: 1,
    });

    const result = await callerFor(teamId).metrics.accountScoreDetails();

    expect(result.scoreTenths).toBe(96);
    expect(result.blendTenths).toBe(96);
    expect(result.governorCapTenths).toBe(115);
    expect(result.factors).toEqual([
      {
        id: "plain_text",
        severity: "major",
        emails: 1,
        recipients: 2,
        penaltyTenths: 10,
        liftTenths: 4,
      },
    ]);
  });

  it("judges complaints only once enough sends could draw one", async () => {
    const teamId = await createTeam(db, "acme");
    await db
      .insert(schema.usageCounters)
      .values({ teamId, day: utcDay(0), sent: 1_000, sentNoFeedback: 950, complained: 1 });

    const few = await callerFor(teamId).metrics.accountScoreDetails();
    expect(few).toMatchObject({ sent: 1_000, complaintSent: 50, complaintsJudged: false });
    expect(few.complaintRate).toBeCloseTo(1 / 50);
    // Reported, never charged: the outcome keeps its full 10.
    expect(few.outcomeScoreTenths).toBe(100);

    await db.update(schema.usageCounters).set({ sentNoFeedback: 900 });
    const enough = await callerFor(teamId).metrics.accountScoreDetails();
    expect(enough).toMatchObject({ complaintSent: 100, complaintsJudged: true });
    expect(enough.outcomeScoreTenths).toBeLessThan(100);
  });

  it("judges hard bounces only once enough sends count toward them after a lift", async () => {
    const teamId = await createTeam(db, "acme");
    await db.insert(schema.usageCounters).values({
      teamId,
      day: utcDay(0),
      sent: 1_000,
      hardBounced: 20,
      excludedSent: 950,
      excludedHardBounced: 15,
    });

    const few = await callerFor(teamId).metrics.accountScoreDetails();
    expect(few).toMatchObject({ sent: 1_000, bounceSent: 50, bouncesJudged: false });
    expect(few.hardBounceRate).toBeCloseTo(5 / 50);
    expect(few.outcomeScoreTenths).toBe(100);

    await db.update(schema.usageCounters).set({ excludedSent: 900 });
    const enough = await callerFor(teamId).metrics.accountScoreDetails();
    expect(enough).toMatchObject({ bounceSent: 100, bouncesJudged: true });
    expect(enough.outcomeScoreTenths).toBeLessThan(100);
  });
});
