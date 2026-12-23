import { randomUUID } from "node:crypto";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTestDb } from "@millionsend/test-utils";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acceptEmail, verifySenderDomain } from "../src/accept-email.js";
import {
  countSubdomainInboxes,
  isNameHeldByAnotherTeam,
  liveInboxesRefusal,
  subdomainsSwitchRefusal,
} from "../src/domain-lookup.js";
import type { InboxActor } from "../src/inboxes/activity.js";
import { createDraft, sendDraft } from "../src/inboxes/drafts.js";
import { createInbox } from "../src/inboxes/inboxes.js";
import { replyInThread, sendNewFromInbox } from "../src/inboxes/send.js";
import { ingestReceivedEmail } from "../src/receiving/ingest.js";
import { decideRecipient } from "../src/receiving/rcpt.js";
import { sendingDomainYoung } from "../src/screening.js";
import {
  addThread,
  billing,
  type InboxRow,
  mime,
  receive,
  seedWorld,
  type World,
} from "./inbox-send-fixtures.js";

const KEY: InboxActor = { kind: "api_key", apiKeyId: randomUUID(), inboxId: null };
const USER: InboxActor = { kind: "user", userId: "u1" };
const NO_INBOX = { accept: false, code: 550, enhanced: "5.1.1", ttlSeconds: 0 };
const NO_DOMAIN = { accept: false, code: 550, enhanced: "5.1.1", ttlSeconds: 10 };

let db: Db;
let close: () => Promise<void>;
let w: World;
let other: World;
let ada: InboxRow;

type DomainValues = Partial<typeof schema.domains.$inferInsert>;
const setDomain = (values: DomainValues, id = w.domainId) =>
  db.update(schema.domains).set(values).where(eq(schema.domains.id, id));
async function addDomain(teamId: string, name: string, values: DomainValues = {}) {
  const [row] = await db
    .insert(schema.domains)
    .values({ teamId, name, region: "us-east-1", status: "verified", ...values })
    .returning({ id: schema.domains.id });
  if (!row) throw new Error("domain insert failed");
  return row.id;
}
const dropDomain = (id: string) => db.delete(schema.domains).where(eq(schema.domains.id, id));

const inboxAt = (email_address: string, input = {}) =>
  createInbox(
    db,
    { sharedInboxDomain: w.sharedDomain, receivingEnabled: true },
    {
      teamId: w.teamId,
      plan: "pro",
      isCloud: true,
      actor: KEY,
      input: { email_address, ...input },
    },
  );
async function inboxRow(address: string): Promise<InboxRow> {
  const [row] = await db
    .select()
    .from(schema.inboxes)
    .where(eq(schema.inboxes.emailAddress, address));
  if (!row) throw new Error(`no inbox ${address}`);
  return row;
}
const decide = (recipient: string) => decideRecipient(db, { recipient, isCloud: false });
const sender = (from: string, teamId = w.teamId) => verifySenderDomain(db, teamId, from);
const from = async (emailId: string | undefined) =>
  (
    await db
      .select({ from: schema.emails.from, domainId: schema.emails.domainId })
      .from(schema.emails)
      .where(eq(schema.emails.id, emailId ?? randomUUID()))
  )[0];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  w = await seedWorld(db, "subs", "example.com");
  other = await seedWorld(db, "others", "example.net");
  await setDomain({ receivingSubdomains: true, receivingCatchAll: true });
  const created = await inboxAt("ada@acme.example.com");
  if (!created.ok) throw new Error(created.error.message);
  ada = await inboxRow("ada@acme.example.com");
});
afterAll(() => close());
beforeEach(() =>
  setDomain({ receivingEnabled: true, receivingSubdomains: true, status: "verified" }),
);

describe("sending from a subdomain of a domain that takes them", () => {
  it("goes out on the parent's row under the subdomain's own name", async () => {
    expect(ada.domainId).toBe(w.domainId);
    expect(await sender("Ada <ada@ACME.example.com>")).toEqual({
      ok: true,
      domainId: w.domainId,
      domainName: "example.com",
      region: "us-east-1",
      fromDomain: "acme.example.com",
      address: "ada@ACME.example.com",
    });
  });

  it("replies, sends a draft and starts a conversation from the inbox's address", async () => {
    const threadId = await addThread(w, ada.id);
    const received = await receive(w, { inbox: ada, threadId });
    const base = { teamId: w.teamId, billing: await billing(w), inboxId: ada.id };
    const reply = await replyInThread(db, w.deps, {
      ...base,
      actor: KEY,
      threadId,
      emailId: received.id,
      body: { text: "Thanks" },
      idempotencyKey: null,
    });
    const draft = await createDraft(db, w.deps, {
      teamId: w.teamId,
      inboxId: ada.id,
      actor: KEY,
      input: { to: "someone@example.org", subject: "Hi", text: "Hello" },
    });
    if (!draft.ok) throw new Error(draft.error.message);
    const drafted = await sendDraft(db, w.deps, {
      ...base,
      actor: USER,
      draftId: draft.draft.id,
      idempotencyKey: null,
    });
    const fresh = await sendNewFromInbox(db, w.deps, {
      ...base,
      actor: USER,
      message: { to: ["someone@example.org"], subject: "Hi", text: "Hello" },
    });
    for (const out of [reply, drafted, fresh]) {
      if (out.kind !== "sent") throw new Error(`expected a send, got ${JSON.stringify(out)}`);
      const row = await from(out.email.id);
      expect(row?.from).toContain("ada@acme.example.com");
      expect(row?.domainId).toBe(w.domainId);
    }
  });

  it("holds a generic send from the inbox's address to the inbox's own rules", async () => {
    expect(
      await acceptEmail(
        w.deps,
        { teamId: w.teamId, billing: await billing(w), apiKeyId: null, inboxId: null },
        {
          from: "ada@acme.example.com",
          to: ["someone@example.org"],
          subject: "Hi",
          text: "Hello",
          domainId: w.domainId,
        },
      ),
    ).toMatchObject({ ok: false, reason: "inbox_send_policy" });
  });

  it("reads the parent's age for a broadcast screened by its sender's name", async () => {
    await setDomain({ registeredAt: new Date("2020-01-01T00:00:00Z") });
    const young = (name: string) =>
      sendingDomainYoung(db, { teamId: w.teamId, name }, new Date("2026-06-01T00:00:00Z"));
    expect(await young("acme.example.com")).toBe(false);
    expect(await young("a.b.example.com")).toBeNull();
  });

  it("is refused while the switch or receiving is off, the parent unverified, or two labels down", async () => {
    const refused = { ok: false, reason: "unverified_domain", fromDomain: "acme.example.com" };
    for (const values of [
      { receivingSubdomains: false },
      { receivingEnabled: false },
      { status: "failed" as const },
    ]) {
      await setDomain({ receivingEnabled: true, receivingSubdomains: true, ...values });
      expect(await sender("ada@acme.example.com"), JSON.stringify(values)).toEqual(refused);
    }
    await setDomain({ receivingEnabled: true, receivingSubdomains: true, status: "verified" });
    expect(await sender("ada@a.b.example.com")).toMatchObject({ ok: false });
    expect(await sender("ada@acme.example.com", other.teamId)).toMatchObject({ ok: false });
  });
});

describe("receiving at a subdomain", () => {
  it("delivers to its inbox and refuses every other address, cached for none", async () => {
    // The parent is a catch-all; its subdomains are not.
    expect(await decide("anyone@example.com")).toMatchObject({ accept: true });
    expect(await decide("Ada+tag@acme.example.com")).toEqual({ accept: true, ttlSeconds: 0 });
    expect(await decide("nobody@acme.example.com")).toMatchObject(NO_INBOX);
    expect(await decide("nobody@globex.example.com")).toMatchObject(NO_INBOX);
    expect(await decide("ada@a.b.example.com")).toMatchObject(NO_DOMAIN);
  });

  const deliver = async (recipients: string[]) =>
    ingestReceivedEmail(
      {
        db,
        keyring: w.deps.keyring,
        isCloud: false,
        inboxKeys: w.keys,
        judgeAvailable: false,
      } as Parameters<typeof ingestReceivedEmail>[0],
      {
        raw: await mime({
          from: "sender@sender.example",
          to: recipients.join(", "),
          subject: "Hello",
          text: "Hi",
          messageId: `<${randomUUID()}@sender.example>`,
        }),
        envelope: {
          mailFrom: "sender@sender.example",
          recipients,
          clientIp: "192.0.2.10",
          helo: "mail.sender.example",
          tls: null,
          auth: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
          receivedAt: new Date().toISOString(),
        },
      },
    );
  const inboxesOf = async (result: Awaited<ReturnType<typeof deliver>>) => {
    if (!result.ok) throw new Error(`refused ${result.code}`);
    const id = result.stored[0]?.id ?? "";
    const rows = await db
      .select({ inboxId: schema.receivedEmailInboxes.inboxId })
      .from(schema.receivedEmailInboxes)
      .where(eq(schema.receivedEmailInboxes.receivedEmailId, id));
    const [row] = await db
      .select({ domainIds: schema.receivedEmails.domainIds })
      .from(schema.receivedEmails)
      .where(eq(schema.receivedEmails.id, id));
    return { inboxes: rows.map((r) => r.inboxId), domainIds: row?.domainIds };
  };

  it("stores the message in the inbox, under the parent's row", async () => {
    expect(await inboxesOf(await deliver(["ada@acme.example.com"]))).toEqual({
      inboxes: [ada.id],
      domainIds: [w.domainId],
    });
    expect(await deliver(["nobody@acme.example.com"])).toMatchObject({ ok: false, code: 554 });
  });

  it("sends a subdomain's role mail to the parent's inbox of that name, and to nothing else", async () => {
    expect(await decide("abuse@acme.example.com")).toMatchObject(NO_INBOX);
    expect((await inboxAt("abuse@example.com")).ok).toBe(true);
    const abuse = await inboxRow("abuse@example.com");
    expect(await decide("Abuse@globex.example.com")).toEqual({ accept: true, ttlSeconds: 0 });
    expect((await inboxesOf(await deliver(["abuse@globex.example.com"]))).inboxes).toEqual([
      abuse.id,
    ]);
    expect(await decide("abuse+x@globex.example.com")).toMatchObject(NO_INBOX);
    expect(await decide("postmaster@acme.example.com")).toMatchObject(NO_INBOX);
    for (const local of ["abuse", "postmaster"]) {
      expect(await inboxAt(`${local}@acme.example.com`)).toMatchObject({ ok: false });
    }
  });

  it("is refused as an unknown domain while the switch or receiving is off", async () => {
    for (const values of [{ receivingSubdomains: false }, { receivingEnabled: false }]) {
      await setDomain({ receivingEnabled: true, receivingSubdomains: true, ...values });
      expect(await decide("ada@acme.example.com"), JSON.stringify(values)).toMatchObject(NO_DOMAIN);
      expect(await deliver(["ada@acme.example.com"])).toMatchObject({ ok: false, code: 554 });
      expect(await inboxAt("leo@acme.example.com")).toMatchObject({ ok: false });
    }
  });

  it("keeps receiving through a lapse in the parent's status, as its own name does", async () => {
    await setDomain({ status: "failed" });
    expect(await decide("ada@example.com")).toMatchObject({ accept: true });
    expect(await decide("ada@acme.example.com")).toMatchObject({ accept: true });
    expect(await inboxAt("leo@acme.example.com")).toMatchObject({ ok: false });
  });
});

describe("a row of the exact name", () => {
  it("wins over the parent in the same team, whatever its status", async () => {
    const id = await addDomain(w.teamId, "acme.example.com", { status: "pending" });
    expect(await sender("ada@acme.example.com")).toMatchObject({ ok: false });
    expect(await decide("ada@acme.example.com")).toMatchObject(NO_DOMAIN);
    await setDomain({ status: "verified", receivingEnabled: true }, id);
    expect(await sender("ada@acme.example.com")).toMatchObject({ ok: true, domainId: id });
    // The inbox made under the parent still gets its mail.
    expect(await decide("ada@acme.example.com")).toMatchObject({ accept: true });
    await dropDomain(id);
    expect(await sender("ada@acme.example.com")).toMatchObject({ domainId: w.domainId });
  });

  it("wins over the parent when it is another team's", async () => {
    const id = await addDomain(other.teamId, "globex.example.com", { receivingEnabled: true });
    expect(await sender("leo@globex.example.com")).toMatchObject({ ok: false });
    expect(await sender("leo@globex.example.com", other.teamId)).toMatchObject({ domainId: id });
    expect(await inboxAt("leo@globex.example.com")).toMatchObject({ ok: false });
    expect(await decide("abuse@globex.example.com")).toMatchObject(NO_INBOX);
    await dropDomain(id);
  });

  it("can't be added by another team while the parent takes its subdomains", async () => {
    const held = (name: string, teamId = other.teamId) =>
      isNameHeldByAnotherTeam(db, { teamId, name });
    expect(await held("acme.example.com")).toBe(true);
    expect(await held("example.com")).toBe(true);
    expect(await held("a.b.example.com")).toBe(false);
    expect(await held("acme.example.com", w.teamId)).toBe(false);
    // A pause of receiving gives no name away.
    await setDomain({ receivingEnabled: false });
    expect(await held("acme.example.com")).toBe(true);
    await setDomain({ receivingSubdomains: false });
    expect(await held("acme.example.com")).toBe(false);
  });
});

describe("names a live inbox can't lose or be given", () => {
  it("counts the team's own live inboxes at exactly that name", async () => {
    const refusal = (name: string, teamId = w.teamId) => liveInboxesRefusal(db, { teamId, name });
    expect(await refusal("acme.example.com")).toBe(
      "An inbox lives at acme.example.com and would stop receiving: delete it first",
    );
    expect(await refusal("globex.example.com")).toBeNull();
    expect(await refusal("acme.example.com", other.teamId)).toBeNull();
  });

  it("refuses an inbox at the parent's return-path or tracking subdomain", async () => {
    await setDomain({ trackingSubdomain: "links" });
    for (const label of ["send", "links"]) {
      expect(await inboxAt(`ada@${label}.example.com`), label).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("return-path or tracking subdomain") },
      });
    }
  });
});

describe("the switch", () => {
  const refusal = async (enabled: boolean, receiving = true) => {
    const [domain] = await db
      .select()
      .from(schema.domains)
      .where(eq(schema.domains.id, w.domainId));
    if (!domain) throw new Error("no domain");
    return subdomainsSwitchRefusal(db, { domain, enabled, receiving });
  };

  it("needs the domain verified and receiving to turn on", async () => {
    await setDomain({ receivingSubdomains: false });
    expect(await refusal(true)).toBeNull();
    expect(await refusal(true, false)).toEqual({ reason: "not_receiving" });
    await setDomain({ status: "pending" });
    expect(await refusal(true)).toEqual({ reason: "not_receiving" });
  });

  it("stays on while inboxes live on subdomains, the domain's own not counted", async () => {
    expect(await refusal(false)).toEqual({ reason: "live_inboxes", count: 1 });
    const own = { id: w.domainId, name: "example.com" };
    expect(await countSubdomainInboxes(db, own)).toBe(1);
    await db
      .update(schema.inboxes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.inboxes.id, ada.id));
    expect(await refusal(false)).toBeNull();
  });
});
