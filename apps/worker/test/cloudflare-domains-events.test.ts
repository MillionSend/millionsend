import {
  type CloudflareEmailClient,
  createCloudflareClient,
  immediateSendEvents,
  parseCloudflareEvent,
} from "@millionsend/cloudflare";
import { hashRecipient } from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import type { DnsResolver, SesIdentityClient } from "@millionsend/ses";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reapUnverifiedDomains, reverifyDomains } from "../src/handlers/cron.js";
import { processSesEvent } from "../src/handlers/process-ses-event.js";

let db: Db;
let close: () => Promise<void>;
let teamId: string;

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  teamId = await createTeam(db, "cloudflare-team");
});
afterEach(() => close());

/** SES must never be asked about a Cloudflare domain. */
const noSes = (): SesIdentityClient => ({
  async send() {
    throw new Error("SES asked about a Cloudflare domain");
  },
});

function cloudflareAnswering(
  routes: Record<string, { status?: number; body: unknown }>,
  calls: string[] = [],
): CloudflareEmailClient {
  return createCloudflareClient({
    accountId: "acc",
    apiToken: "t",
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${new URL(String(url)).pathname.replace("/client/v4", "")}`;
      calls.push(key);
      const answer = routes[key];
      if (!answer) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
    }) as typeof fetch,
  });
}

const RECORDS = [
  {
    group: "verification" as const,
    type: "TXT" as const,
    name: "cf-bounce._domainkey.acme.dev",
    value: '"v=DKIM1; p=CF"',
  },
  {
    group: "sending" as const,
    type: "MX" as const,
    name: "cf-bounce.acme.dev",
    value: "route1.mx.cloudflare.net",
    priority: 10,
  },
  {
    group: "sending" as const,
    type: "TXT" as const,
    name: "cf-bounce.acme.dev",
    value: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
  },
];

const liveDns: DnsResolver = {
  resolveTxt: async (name) => {
    if (name === "cf-bounce._domainkey.acme.dev") return [["v=DKIM1; p=CF"]];
    if (name === "cf-bounce.acme.dev") return [["v=spf1 include:_spf.mx.cloudflare.net ~all"]];
    return [];
  },
  resolveMx: async (name) =>
    name === "cf-bounce.acme.dev" ? [{ priority: 10, exchange: "route1.mx.cloudflare.net" }] : [],
  resolveCname: async () => [],
};

async function insertCloudflareDomain(fields: { createdAt?: Date } = {}): Promise<string> {
  const [row] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "acme.dev",
      region: "cloudflare",
      status: "pending",
      dkimSelector: "cf-bounce",
      mailFromSubdomain: "cf-bounce",
      cloudflareZoneId: "zone1",
      cloudflareSubdomainId: "sub1",
      providerRecords: RECORDS,
      ...(fields.createdAt ? { createdAt: fields.createdAt } : {}),
    })
    .returning({ id: schema.domains.id });
  if (!row) throw new Error("insert failed");
  return row.id;
}

const statusPath = "GET /zones/zone1/email/sending/subdomains/sub1/dns/status";

describe("reverifyDomains on Cloudflare's lane", () => {
  it("promotes a domain Cloudflare reads as ready, checking its own records", async () => {
    const id = await insertCloudflareDomain();
    const calls: string[] = [];
    await reverifyDomains(db, {
      clientForRegion: noSes,
      cloudflare: cloudflareAnswering(
        { [statusPath]: { body: { success: true, result: { status: "ready", errors: [] } } } },
        calls,
      ),
      resolver: liveDns,
    });
    const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
    expect(row?.status).toBe("verified");
    expect(row?.verifiedAt).not.toBeNull();
    expect(calls).toEqual([statusPath]);
    expect(row?.dnsRecords?.map((r) => [r.name, r.status])).toContainEqual([
      "cf-bounce._domainkey.acme.dev",
      "found",
    ]);
  });

  const readyStatus = { body: { success: true, result: { status: "ready", errors: [] } } };

  it("reads the records again when Cloudflare is ready but the stored ones are out of date", async () => {
    const id = await insertCloudflareDomain();
    const old = RECORDS.map((r) => (r.group === "verification" ? { ...r, value: '"p=OLD"' } : r));
    await db
      .update(schema.domains)
      .set({ status: "verified", providerRecords: old })
      .where(eq(schema.domains.id, id));
    const wire = RECORDS.map(({ value, ...r }) => ({ ...r, content: value }));
    await reverifyDomains(db, {
      clientForRegion: noSes,
      cloudflare: cloudflareAnswering({
        [statusPath]: readyStatus,
        "GET /zones/zone1": { body: { success: true, result: { id: "zone1", name: "acme.dev" } } },
        "GET /zones/zone1/email/sending/subdomains/sub1/dns": {
          body: { success: true, result: wire },
        },
      }),
      resolver: liveDns,
    });
    const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
    expect(row?.status).toBe("verified");
    expect(row?.providerRecords).toEqual(RECORDS);
  });

  it("never verifies on records alone: an empty list, or a status that is not ready", async () => {
    const id = await insertCloudflareDomain();
    const statusWith = async (status: string, records: typeof RECORDS) => {
      await db
        .update(schema.domains)
        .set({ status: "pending", lastCheckedAt: null, providerRecords: records })
        .where(eq(schema.domains.id, id));
      await reverifyDomains(db, {
        clientForRegion: noSes,
        cloudflare: cloudflareAnswering({
          [statusPath]: { body: { success: true, result: { status, errors: [] } } },
        }),
        resolver: liveDns,
      });
      const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
      return row?.status;
    };
    expect(await statusWith("unconfigured", [])).toBe("pending");
    expect(await statusWith("misconfigured", RECORDS)).toBe("pending");
  });

  it("fails a domain whose sending entry Cloudflare no longer has", async () => {
    const id = await insertCloudflareDomain();
    await reverifyDomains(db, {
      clientForRegion: noSes,
      cloudflare: cloudflareAnswering({
        [statusPath]: {
          status: 404,
          body: { success: false, errors: [{ code: 2033, message: "not found" }] },
        },
      }),
      resolver: liveDns,
    });
    const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
    expect(row?.status).toBe("failed");
  });

  it("leaves the domain as it was while Cloudflare is not configured", async () => {
    const id = await insertCloudflareDomain();
    const result = await reverifyDomains(db, { clientForRegion: noSes, resolver: liveDns });
    expect(result.failed).toBe(1);
    const [row] = await db.select().from(schema.domains).where(eq(schema.domains.id, id));
    expect(row?.status).toBe("pending");
  });
});

describe("reapUnverifiedDomains on Cloudflare's lane", () => {
  it("removes the sending entry of a never-verified domain, then its row", async () => {
    const id = await insertCloudflareDomain({ createdAt: new Date(Date.now() - 80 * 3600_000) });
    const calls: string[] = [];
    const reaped = await reapUnverifiedDomains(db, {
      clientForRegion: noSes,
      cloudflare: cloudflareAnswering(
        {
          [statusPath]: {
            body: { success: true, result: { status: "unconfigured", errors: [] } },
          },
          "DELETE /zones/zone1/email/sending/subdomains/sub1": {
            body: { success: true, errors: [] },
          },
        },
        calls,
      ),
    });
    expect(reaped).toBe(1);
    expect(calls).toContain("DELETE /zones/zone1/email/sending/subdomains/sub1");
    expect(await db.select().from(schema.domains).where(eq(schema.domains.id, id))).toEqual([]);
  });
});

describe("Cloudflare events through processSesEvent", () => {
  async function sentEmail(to: string[]): Promise<string> {
    const [row] = await db
      .insert(schema.emails)
      .values({
        teamId,
        from: "news@acme.dev",
        to,
        subject: "s",
        latestStatus: "sent",
        sentAt: new Date(),
      })
      .returning({ id: schema.emails.id });
    if (!row) throw new Error("insert failed");
    return row.id;
  }

  const statusOf = async (id: string) =>
    (
      await db
        .select({ s: schema.emails.latestStatus, mid: schema.emails.sesMessageId })
        .from(schema.emails)
        .where(eq(schema.emails.id, id))
    )[0];

  it("joins the send's own bounce by email id before the message id is recorded, and suppresses", async () => {
    const emailId = await sentEmail(["gone@example.org"]);
    const [keyed] = immediateSendEvents(
      { messageId: "cf-1", delivered: [], permanentBounces: ["gone@example.org"], suppressed: [] },
      { emailId },
    );
    if (!keyed) throw new Error("no event");
    await processSesEvent(db, keyed.event, { snsMessageId: keyed.dedupeKey });
    expect(await statusOf(emailId)).toEqual({ s: "bounced", mid: "cf-1" });
    const [supp] = await db
      .select()
      .from(schema.suppressions)
      .where(eq(schema.suppressions.emailHash, hashRecipient("gone@example.org")));
    expect(supp?.reason).toBe("hard_bounce");

    // The subscription's copy of the same bounce is a no-op.
    const later = parseCloudflareEvent({
      type: "cf.email.sending.message.bounced",
      source: { type: "email.sending", zoneId: "z", domain: "acme.dev" },
      payload: {
        eventId: "e1",
        messageId: "cf-1",
        recipient: "gone@example.org",
        bounce: { type: "hard" },
        delivery: { status: "bounced" },
      },
      metadata: { accountId: "acc", eventTimestamp: new Date().toISOString() },
    });
    if (!later) throw new Error("not parsed");
    await processSesEvent(db, later.event, { snsMessageId: later.dedupeKey });
    const events = await db
      .select()
      .from(schema.emailEvents)
      .where(eq(schema.emailEvents.emailId, emailId));
    expect(events.filter((e) => e.type === "bounced")).toHaveLength(1);
  });

  it("records a delivery and a complaint from the subscription", async () => {
    const emailId = await sentEmail(["reader@example.org"]);
    await db
      .update(schema.emails)
      .set({ sesMessageId: "cf-2" })
      .where(eq(schema.emails.id, emailId));
    const envelope = (name: string, payload: Record<string, unknown>) => ({
      type: `cf.email.sending.message.${name}`,
      source: { type: "email.sending", zoneId: "z", domain: "acme.dev" },
      payload: { eventId: name, messageId: "cf-2", recipient: "reader@example.org", ...payload },
      metadata: { accountId: "acc", eventTimestamp: new Date().toISOString() },
    });
    for (const raw of [
      envelope("delivered", { delivery: { status: "delivered", smtpResponse: "250 ok" } }),
      envelope("complained", { complaint: { type: "abuse" } }),
    ]) {
      const keyed = parseCloudflareEvent(raw);
      if (!keyed) throw new Error("not parsed");
      await processSesEvent(db, keyed.event, { snsMessageId: keyed.dedupeKey });
    }
    expect((await statusOf(emailId))?.s).toBe("complained");
    const [supp] = await db
      .select()
      .from(schema.suppressions)
      .where(eq(schema.suppressions.emailHash, hashRecipient("reader@example.org")));
    expect(supp?.reason).toBe("complaint");
  });
});
