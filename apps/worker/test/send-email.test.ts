import { randomBytes, randomUUID } from "node:crypto";
import {
  acceptEmail,
  bookFreeBurst,
  DAY_MS,
  EnvKeyring,
  encryptEmailBody,
  FREE_BURST,
  FREE_BURST_REFILL_MS,
  hashRecipient,
  releaseFreeFuse,
  SYSTEM_MAIL_TAG,
  sealAttachments,
  sendSystemMail,
  utcDay,
  verifyClickToken,
  verifyOpenToken,
  verifyUnsubscribeToken,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drainQuotaParked } from "../src/handlers/cron.js";
import {
  createTokenBucket,
  type SendDeps,
  type SesSender,
  sendEmail,
} from "../src/handlers/send-email.js";

let db: Db;
let close: () => Promise<void>;
let teamId: string;
let domainId: string;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  teamId = await createTeam(db, "send-team");
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "acme.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      sesConfigurationSet: "ms-config-set",
      // The suite's tracking assertions are calibrated to a click-tracking
      // domain; the column default is off, so opt in explicitly.
      clickTracking: true,
    })
    .returning({ id: schema.domains.id });
  if (!domain) throw new Error("domain insert failed");
  domainId = domain.id;
});
afterAll(() => close());

interface FakeSend {
  raw: Buffer;
  emailId: string;
  bcc?: string[] | null | undefined;
  configurationSetName?: string | undefined;
  region?: string | undefined;
  tenantName?: string | undefined;
  poolOwnerId?: string | undefined;
}

function fakeSes(messageId = "fake-mid"): { ses: SesSender; sends: FakeSend[] } {
  const sends: FakeSend[] = [];
  return {
    sends,
    ses: {
      async sendRaw(params) {
        sends.push(params);
        return { messageId };
      },
    },
  };
}

const trackingSecret = randomBytes(32);

// nodemailer quoted-printable-encodes the html part and soft-wraps at 76 cols;
// dropping the `=\r\n` soft breaks reassembles token URLs (base64url chars are
// never QP-encoded) so they can be matched and verified.
function unwrapQp(mime: string): string {
  return mime.replace(/=\r\n/g, "");
}

async function insertEmail(
  overrides: Partial<typeof schema.emails.$inferInsert> = {},
  bodyHtml = "<b>hi</b>",
  bodyText: string | null = "hi",
): Promise<string> {
  const encrypted = await encryptEmailBody({ html: bodyHtml, text: bodyText }, keyring);
  const [row] = await db
    .insert(schema.emails)
    .values({
      teamId,
      domainId,
      from: "Acme <a@acme.dev>",
      to: ["r@example.com"],
      subject: "greetings",
      latestStatus: "queued",
      bodyCiphertext: encrypted.ciphertext,
      bodyIv: encrypted.iv,
      bodyWrappedDek: encrypted.wrappedDek,
      bodyKeyVersion: encrypted.keyVersion,
      ...overrides,
    })
    .returning({ id: schema.emails.id });
  if (!row) throw new Error("email insert failed");
  return row.id;
}

async function insertContact(email: string): Promise<string> {
  const [row] = await db
    .insert(schema.contacts)
    .values({ teamId, email })
    .returning({ id: schema.contacts.id });
  if (!row) throw new Error("contact insert failed");
  return row.id;
}

it("sends a queued email: MIME, join key, status, event row", async () => {
  const { ses, sends } = fakeSes("mid-happy");
  const deps: SendDeps = { keyring, ses };
  const emailId = await insertEmail();

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  expect(sends).toHaveLength(1);
  const mime = sends[0]?.raw.toString("utf8") ?? "";
  // Header casing is normalized by nodemailer; compare case-insensitively.
  expect(mime.toLowerCase()).toContain(`x-millionsend-email-id: ${emailId}`);
  expect(mime).toContain("Subject: greetings");
  expect(mime).toContain("r@example.com");
  expect(sends[0]?.configurationSetName).toBe("ms-config-set");
  expect(sends[0]?.region).toBe("us-east-1");
  expect(sends[0]?.emailId).toBe(emailId);
  // The suite's domain is not tenant-associated, so no TenantName rides along.
  expect(sends[0]?.tenantName).toBeUndefined();

  // Transactional mail carries none of the bulk-class headers.
  for (const h of ["List-Id", "List-Unsubscribe", "Precedence", "Auto-Submitted"]) {
    expect(mime.toLowerCase()).not.toContain(`${h.toLowerCase()}:`);
  }

  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.sesMessageId).toBe("mid-happy");
  expect(row?.latestStatus).toBe("sent");
  expect(row?.sentAt).toBeInstanceOf(Date);
  const events = await db
    .select()
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, emailId));
  expect(events.map((e) => e.type)).toEqual(["sent"]);
  const [usage] = await db
    .select({ sent: schema.usageCounters.sent })
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.day, utcDay()));
  expect(usage?.sent).toBe(1);
});

it("sends from a subdomain only while its domain still takes it and no other row has the name", async () => {
  const { ses, sends } = fakeSes("mid-subdomain");
  const parent = (receivingSubdomains: boolean) =>
    db
      .update(schema.domains)
      .set({ receivingEnabled: receivingSubdomains, receivingSubdomains })
      .where(eq(schema.domains.id, domainId));
  const send = async () =>
    sendEmail(
      db,
      { keyring, ses },
      { emailId: await insertEmail({ from: "Ada <ada@globex.acme.dev>" }) },
    );
  await parent(true);
  expect(await send()).toBe("sent");
  await parent(false);
  expect(await send()).toBe("failed");
  await parent(true);
  const [row] = await db
    .insert(schema.domains)
    .values({
      teamId: await createTeam(db, "subdomain-holder"),
      name: "globex.acme.dev",
      region: "us-east-1",
    })
    .returning({ id: schema.domains.id });
  expect(await send()).toBe("failed");
  expect(sends).toHaveLength(1);
  await db.delete(schema.domains).where(eq(schema.domains.id, row?.id ?? ""));
  await parent(false);
});

it("sends from the shared onboarding sender without a team domain, on the instance defaults", async () => {
  const platform = "MillionSend <onboarding@ms.example>";
  const { ses, sends } = fakeSes("mid-onboarding");
  const deps: SendDeps = {
    keyring,
    ses,
    defaultConfigurationSet: "instance-set",
    onboardingEmailFrom: platform,
  };
  const emailId = await insertEmail({ domainId: null, from: platform });

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.configurationSetName).toBe("instance-set");
  expect(sends[0]?.region).toBeUndefined();

  // Without the instance sender configured, a domainless row is unsendable.
  const orphan = await insertEmail({ domainId: null, from: platform });
  expect(await sendEmail(db, { keyring, ses }, { emailId: orphan })).toBe("failed");
});

it("a broadcast send carries the RFC bulk-mail headers", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Product news", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({ teamId, topicId: topic.id, from: "Acme <a@acme.dev>", subject: "hi" })
    .returning({ id: schema.broadcasts.id });
  if (!broadcast) throw new Error("broadcast insert failed");

  const { ses, sends } = fakeSes("mid-bulk");
  const contactId = await insertContact("r@example.com");
  const emailId = await insertEmail({ broadcastId: broadcast.id, contactId });
  const unsubscribeSecret = randomBytes(32);
  const deps: SendDeps = {
    keyring,
    ses,
    unsubscribe: { secretKey: unsubscribeSecret, baseUrl: "https://app.example.com" },
  };

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  // Unfold RFC 5322 header folding before matching; nodemailer normalizes
  // header casing, so compare case-insensitively like the transactional test.
  const mime = (sends[0]?.raw.toString("utf8") ?? "").replace(/\r\n[ \t]/g, "");
  const lowerMime = mime.toLowerCase();
  // The topic's list, whichever broadcast goes to it.
  expect(lowerMime).toContain(`list-id: <${topic.id}.acme.dev>`);
  expect(lowerMime).toContain("precedence: bulk");
  expect(lowerMime).toContain("auto-submitted: auto-generated");
  expect(lowerMime).toContain("list-unsubscribe:");
  expect(lowerMime).toContain("list-unsubscribe-post: list-unsubscribe=one-click");
  const token = mime.match(/unsubscribe\/([A-Za-z0-9_.-]+)/)?.[1] ?? "";
  expect(verifyUnsubscribeToken(token, unsubscribeSecret)).toEqual({
    contactId,
    topicId: topic.id,
    emailId,
  });
});

it("broadcasts without a topic share one List-Id per sending domain", async () => {
  const unsubscribe = { secretKey: randomBytes(32), baseUrl: "https://app.example.com" };
  for (const n of [1, 2]) {
    const [broadcast] = await db
      .insert(schema.broadcasts)
      .values({ teamId, from: "Acme <a@acme.dev>", subject: `hi ${n}` })
      .returning({ id: schema.broadcasts.id });
    if (!broadcast) throw new Error("broadcast insert failed");
    const to = `everyone-${n}@example.com`;
    const contactId = await insertContact(to);
    const emailId = await insertEmail({ broadcastId: broadcast.id, contactId, to: [to] });
    const { ses, sends } = fakeSes(`mid-bulk-all-${n}`);
    expect(await sendEmail(db, { keyring, ses, unsubscribe }, { emailId })).toBe("sent");
    const mime = (sends[0]?.raw.toString("utf8") ?? "").replace(/\r\n[ \t]/g, "");
    expect(mime.toLowerCase()).toContain("list-id: <broadcasts.acme.dev>");
  }
});

it("a topic send to a contact substitutes both unsubscribe tokens and carries RFC 8058 headers", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Tx receipts", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const contactId = await insertContact("topic-contact@example.com");
  const { ses, sends } = fakeSes("mid-topic");
  const emailId = await insertEmail(
    { topicId: topic.id, to: ["topic-contact@example.com"] },
    '<a href="{{{UNSUBSCRIBE_URL}}}">a</a><a href="{{{RESEND_UNSUBSCRIBE_URL}}}">b</a>',
    "bye: {{{RESEND_UNSUBSCRIBE_URL}}}",
  );
  const unsubscribeSecret = randomBytes(32);
  const deps: SendDeps = {
    keyring,
    ses,
    unsubscribe: { secretKey: unsubscribeSecret, baseUrl: "https://app.example.com" },
  };

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "").replace(/\r\n[ \t]/g, "");
  expect(mime).not.toContain("{{{");
  const lowerMime = mime.toLowerCase();
  expect(lowerMime).toMatch(/list-unsubscribe: ?<https:\/\/app\.example\.com\/unsubscribe\//);
  expect(lowerMime).toContain("list-unsubscribe-post: list-unsubscribe=one-click");
  // Both html tokens and the text token expand to the same signed URL.
  const tokens = [...mime.matchAll(/unsubscribe\/([A-Za-z0-9_.-]+)/g)].map((m) => m[1]);
  expect(tokens.length).toBeGreaterThanOrEqual(3);
  for (const t of tokens) {
    expect(verifyUnsubscribeToken(t ?? "", unsubscribeSecret)).toEqual({
      contactId,
      topicId: topic.id,
      emailId,
    });
  }
  // Topic sends are transactional: no bulk-mail class headers.
  expect(lowerMime).not.toContain("precedence:");
  expect(lowerMime).not.toContain("list-id:");
});

it("a topic send keeps a caller-supplied one-click unsubscribe pair instead of the generated one", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Own opt-out", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  await insertContact("own-optout@example.com");
  const { ses, sends } = fakeSes("mid-own-unsub");
  const emailId = await insertEmail({
    topicId: topic.id,
    to: ["own-optout@example.com"],
    headers: {
      "List-Unsubscribe": "<https://api.acme.dev/unsubscribe/abc>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });
  const deps: SendDeps = {
    keyring,
    ses,
    unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
  };

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const lowerMime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "")
    .replace(/\r\n[ \t]/g, "")
    .toLowerCase();
  expect(lowerMime).toContain("list-unsubscribe: <https://api.acme.dev/unsubscribe/abc>");
  expect(lowerMime).not.toContain("app.example.com/unsubscribe/");
  expect(lowerMime).toContain("list-unsubscribe-post: list-unsubscribe=one-click");
});

it("a topic send to a non-contact strips the placeholder tokens and carries no unsubscribe headers", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Tx alerts", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const { ses, sends } = fakeSes("mid-topic-stranger");
  const emailId = await insertEmail(
    { topicId: topic.id, to: ["stranger-topic@example.com"] },
    '<p>hi</p><a href="{{{UNSUBSCRIBE_URL}}}">a</a>',
    "bye: {{{RESEND_UNSUBSCRIBE_URL}}}",
  );
  const deps: SendDeps = {
    keyring,
    ses,
    unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
  };

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).not.toContain("{{{");
  expect(mime.toLowerCase()).not.toContain("list-unsubscribe");
  expect(mime).not.toContain("/unsubscribe/");
});

it("a topic send to more than one address carries no one's unsubscribe link", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Team digest", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  await insertContact("digest-a@example.com");
  await insertContact("digest-b@example.com");
  const deps = (ses: SendDeps["ses"]): SendDeps => ({
    keyring,
    ses,
    unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
  });
  // Every address is a contact, so only the shared MIME stands in the way.
  for (const [n, recipients] of [
    { to: ["digest-a@example.com", "digest-b@example.com"] },
    { to: ["digest-a@example.com"], cc: ["digest-b@example.com"] },
    { to: ["digest-a@example.com"], bcc: ["digest-b@example.com"] },
  ].entries()) {
    const { ses, sends } = fakeSes(`mid-topic-shared-${n}`);
    const emailId = await insertEmail(
      { topicId: topic.id, ...recipients },
      '<p>hi</p><a href="{{{UNSUBSCRIBE_URL}}}">a</a>',
      "bye: {{{RESEND_UNSUBSCRIBE_URL}}}",
    );
    expect(await sendEmail(db, deps(ses), { emailId })).toBe("sent");
    const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
    expect(mime).not.toContain("{{{");
    expect(mime.toLowerCase()).not.toContain("list-unsubscribe");
    expect(mime).not.toContain("/unsubscribe/");
  }
});

it("suppresses a queued broadcast when the contact globally unsubscribes after fan-out", async () => {
  const contactId = await insertContact("late-global@example.com");
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "late" })
    .returning({ id: schema.broadcasts.id });
  if (!broadcast) throw new Error("broadcast insert failed");
  const emailId = await insertEmail({
    broadcastId: broadcast.id,
    contactId,
    to: ["late-global@example.com"],
  });
  await db
    .update(schema.contacts)
    .set({ unsubscribed: true, unsubscribedAt: new Date() })
    .where(eq(schema.contacts.id, contactId));

  const { ses, sends } = fakeSes();
  expect(
    await sendEmail(
      db,
      {
        keyring,
        ses,
        unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
      },
      { emailId },
    ),
  ).toBe("suppressed");
  expect(sends).toHaveLength(0);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("suppressed");
  const [event] = await db
    .select()
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, emailId));
  expect(event).toMatchObject({ type: "suppressed", data: { reason: "contact_unsubscribed" } });
});

it("suppresses a queued broadcast when the recipient is suppressed after fan-out", async () => {
  const address = "late-suppression@example.com";
  const contactId = await insertContact(address);
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "late" })
    .returning({ id: schema.broadcasts.id });
  if (!broadcast) throw new Error("broadcast insert failed");
  const emailId = await insertEmail({ broadcastId: broadcast.id, contactId, to: [address] });
  await db.insert(schema.suppressions).values({
    teamId,
    email: address,
    emailHash: hashRecipient(address),
    reason: "complaint",
  });

  const { ses, sends } = fakeSes();
  expect(
    await sendEmail(
      db,
      {
        keyring,
        ses,
        unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
      },
      { emailId },
    ),
  ).toBe("suppressed");
  expect(sends).toHaveLength(0);
});

it("suppresses a queued broadcast when the contact opts out of its topic after fan-out", async () => {
  const address = "late-topic@example.com";
  const contactId = await insertContact(address);
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Late topic", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({ teamId, topicId: topic.id, from: "Acme <a@acme.dev>", subject: "late" })
    .returning({ id: schema.broadcasts.id });
  if (!broadcast) throw new Error("broadcast insert failed");
  const emailId = await insertEmail({ broadcastId: broadcast.id, contactId, to: [address] });
  await db.insert(schema.contactTopicSubscriptions).values({
    contactId,
    topicId: topic.id,
    subscribed: false,
  });

  const { ses, sends } = fakeSes();
  expect(
    await sendEmail(
      db,
      {
        keyring,
        ses,
        unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
      },
      { emailId },
    ),
  ).toBe("suppressed");
  expect(sends).toHaveLength(0);
});

it("sends through the domain's own SES region, not the deployment default", async () => {
  const [saDomain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "acme.com.br",
      region: "sa-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!saDomain) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-region");
  const emailId = await insertEmail({ domainId: saDomain.id, from: "Acme <a@acme.com.br>" });

  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  expect(sends[0]?.region).toBe("sa-east-1");
});

it("falls back to the deployment configuration set when the domain has none", async () => {
  const [bareDomain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "bare.dev",
      region: "eu-west-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!bareDomain) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-fallback");
  const emailId = await insertEmail({ domainId: bareDomain.id, from: "Bare <a@bare.dev>" });

  const deps: SendDeps = { keyring, ses, defaultConfigurationSet: "deployment-set" };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  expect(sends[0]?.configurationSetName).toBe("deployment-set");
});

it("the domain's configuration set wins over the deployment fallback", async () => {
  const { ses, sends } = fakeSes("mid-domain-set");
  const emailId = await insertEmail();

  const deps: SendDeps = { keyring, ses, defaultConfigurationSet: "deployment-set" };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  expect(sends[0]?.configurationSetName).toBe("ms-config-set");
});

it("skips anything not in queued state — a job cannot force a send", async () => {
  const { ses, sends } = fakeSes();
  const deps: SendDeps = { keyring, ses };
  for (const latestStatus of ["queued_quota", "sent", "failed"] as const) {
    const emailId = await insertEmail({ latestStatus });
    expect(await sendEmail(db, deps, { emailId })).toBe("skipped");
  }
  expect(await sendEmail(db, deps, { emailId: crypto.randomUUID() })).toBe("skipped");
  expect(sends).toHaveLength(0);
});

it("defers a not-yet-due scheduled email back to the queue", async () => {
  const { ses, sends } = fakeSes();
  const due = new Date(Date.now() + 60 * 60 * 1000);
  const emailId = await insertEmail({ scheduledAt: due });
  const rescheduled: { emailId: string; at: Date }[] = [];
  const outcome = await sendEmail(
    db,
    {
      keyring,
      ses,
      reschedule: async (id, at) => {
        rescheduled.push({ emailId: id, at });
      },
    },
    { emailId },
  );
  // "skipped" here would ack the job and strand the email forever.
  expect(outcome).toBe("deferred");
  expect(rescheduled).toEqual([{ emailId, at: due }]);
  expect(sends).toHaveLength(0);
});

it("skips an already-claimed email — no duplicate delivery on retry", async () => {
  const { ses, sends } = fakeSes();
  // A prior attempt claimed the row (sentAt set) and reached SES before its
  // bookkeeping failed; the retry must NOT send again.
  const emailId = await insertEmail({ sentAt: new Date() });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("skipped");
  expect(sends).toHaveLength(0);
});

it("sends once a past schedule has elapsed", async () => {
  const { ses } = fakeSes("mid-scheduled");
  const emailId = await insertEmail({ scheduledAt: new Date(Date.now() - 1000) });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
});

it("missing body (e.g. purged before send) marks the email failed", async () => {
  const { ses, sends } = fakeSes();
  const emailId = await insertEmail({
    bodyCiphertext: null,
    bodyIv: null,
    bodyWrappedDek: null,
    bodyKeyVersion: null,
  });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("failed");
  expect(sends).toHaveLength(0);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("failed");
});

it("SES failure leaves the email queued for the job retry", async () => {
  const ses: SesSender = {
    async sendRaw() {
      throw new Error("throttled");
    },
  };
  const emailId = await insertEmail();
  await expect(sendEmail(db, { keyring, ses }, { emailId })).rejects.toThrow("throttled");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued");
  expect(row?.sesMessageId).toBeNull();
  // The claim must be released, or the retry would skip and strand the email.
  expect(row?.sentAt).toBeNull();
});

it("ends account mail whose link or code expired while it waited, and sends the rest", async () => {
  const { ses, sends } = fakeSes();
  const waited = (kind: string, minutes: number) =>
    insertEmail({
      tags: { [SYSTEM_MAIL_TAG]: kind },
      createdAt: new Date(Date.now() - minutes * 60_000),
    });
  const send = async (emailId: string) => sendEmail(db, { keyring, ses }, { emailId });
  const dead = await waited("password_reset", 31);
  expect(await send(dead)).toBe("failed");
  expect(sends).toHaveLength(0);
  const [event] = await db
    .select({ type: schema.emailEvents.type, data: schema.emailEvents.data })
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, dead));
  expect(event).toMatchObject({ type: "failed", data: { reason: "credential_expired" } });

  expect(await send(await waited("password_reset", 29))).toBe("sent");
  // Three days for an invitation, and no limit on mail that carries no credential.
  expect(await send(await waited("invitation", 48 * 60))).toBe("sent");
  expect(await send(await waited("member.joined", 30 * 24 * 60))).toBe("sent");
});

it("a send cut off at its deadline keeps the claim: SES may have it, so the retry sends nothing", async () => {
  let attempts = 0;
  const ses: SesSender = {
    async sendRaw() {
      attempts += 1;
      throw Object.assign(new Error("Request aborted"), { name: "AbortError" });
    },
  };
  const emailId = await insertEmail({ tags: { [SYSTEM_MAIL_TAG]: "password_reset" } });
  await expect(sendEmail(db, { keyring, ses }, { emailId })).rejects.toThrow("Request aborted");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued");
  expect(row?.sentAt).not.toBeNull();
  // Nothing sends it again, so its credential goes as after a send.
  expect(row?.bodyCiphertext).toBeNull();
  expect(row?.bodyPurgedAt).toBeInstanceOf(Date);

  // The retry stops at the claim before any other check: a hold would
  // otherwise report a send SES may hold as parked.
  const suspend = (suspendedAt: Date | null) =>
    db
      .update(schema.teams)
      .set({ suspendedAt, suspensionReason: suspendedAt ? "manual" : null })
      .where(eq(schema.teams.id, teamId));
  await suspend(new Date());
  try {
    expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("skipped");
  } finally {
    await suspend(null);
  }
  expect(attempts).toBe(1);
});

it("no-ops a canceled email: no SES call, status stays canceled", async () => {
  const { ses, sends } = fakeSes("mid-cancel");
  const deps: SendDeps = { keyring, ses };
  // A future-scheduled email that a cancel flipped to canceled before its
  // send job ran.
  const emailId = await insertEmail({
    latestStatus: "canceled",
    scheduledAt: new Date(Date.now() + 3_600_000),
  });

  expect(await sendEmail(db, deps, { emailId })).toBe("skipped");
  expect(sends).toHaveLength(0);

  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("canceled");
  expect(row?.sentAt).toBeNull();
});

it("a cancel that wins the race blocks the send claim", async () => {
  const { ses, sends } = fakeSes("mid-race");
  const deps: SendDeps = { keyring, ses };
  const emailId = await insertEmail({ scheduledAt: new Date(Date.now() - 1000) });
  // Cancel commits first (queued -> canceled), mirroring the API's CAS.
  await db
    .update(schema.emails)
    .set({ latestStatus: "canceled" })
    .where(eq(schema.emails.id, emailId));

  expect(await sendEmail(db, deps, { emailId })).toBe("skipped");
  expect(sends).toHaveLength(0);
});

it("attachments and custom headers ride the raw MIME; tracking still rewrites the html part", async () => {
  const { ses, sends } = fakeSes("mid-attach");
  const content = Buffer.from("hello attachment").toString("base64");
  const emailId = await insertEmail(
    {
      headers: { "X-Entity-Ref-ID": "ref-1" },
      attachments: await sealAttachments(
        [{ filename: "hi.txt", content, contentType: "text/plain" }],
        keyring,
      ),
    },
    `<a href="https://dest.test/landing">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  // Raw MIME for structure; the qp-unwrapped copy only for URLs inside the
  // html part (unwrapQp would also eat the base64 padding at line ends).
  const raw = sends[0]?.raw.toString("utf8") ?? "";
  const lower = raw.toLowerCase();
  // Structural MIME shape: attachments force multipart/mixed with the
  // alternative body nested inside, plus one attachment part.
  expect(lower).toContain("content-type: multipart/mixed");
  expect(lower).toContain("content-type: multipart/alternative");
  expect(lower).toContain("content-type: text/plain; name=hi.txt");
  expect(lower).toContain("content-disposition: attachment; filename=hi.txt");
  expect(raw).toContain(content);
  // Custom header shipped; the transport-owned join header is still ours.
  expect(lower).toContain("x-entity-ref-id: ref-1");
  expect(lower).toContain(`x-millionsend-email-id: ${emailId}`);
  // Tracking rewrote the html part even on the attachment path.
  const mime = unwrapQp(raw);
  expect(mime).toContain("https://track.example.com/t/c/");
  expect(mime).not.toContain("dest.test");
});

it("Bcc recipients reach SES as Destination only, never inside the message", async () => {
  const { ses, sends } = fakeSes("mid-bcc");
  const emailId = await insertEmail({ to: ["r@example.com"], bcc: ["hidden@example.com"] });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");

  expect(sends[0]?.bcc).toEqual(["hidden@example.com"]);
  const raw = sends[0]?.raw.toString("utf8") ?? "";
  expect(raw).not.toContain("hidden@example.com");
  expect(raw.toLowerCase()).not.toContain("\r\nbcc:");
});

it("printable ASCII header values go out as given, double quotes included; non-ASCII is still encoded", async () => {
  const { ses, sends } = fakeSes("mid-verbatim-headers");
  const otpToken = '"123456"; origin="https://example.com"';
  const long = `k="${"a".repeat(60)}"; b="${"c".repeat(60)}"`;
  const emailId = await insertEmail({
    subject: 'Your "code" is 123456',
    headers: {
      "OTP-Token": otpToken,
      "X-Long": long,
      "X-Unbroken": `"${"x".repeat(1000)}"`,
      "X-Accent": 'olá "mundo"',
      "In-Reply-To": "parent@acme.dev",
      References: "<root@acme.dev> parent@acme.dev",
    },
  });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");

  const raw = sends[0]?.raw.toString("utf8") ?? "";
  const head = raw.slice(0, raw.indexOf("\r\n\r\n"));
  // Unfolded the way a receiver reads it; names lowercased (nodemailer
  // normalizes their casing), values left exact.
  const fields = head
    .replace(/\r\n(?=[ \t])/g, "")
    .split("\r\n")
    .map((line) => line.replace(/^[^:]+/, (name) => name.toLowerCase()));
  expect(fields).toContain(`otp-token: ${otpToken}`);
  expect(fields).toContain('subject: Your "code" is 123456');
  expect(fields).toContain(`x-long: ${long}`);
  // Folded at its own whitespace, while a word no fold can fit within 998
  // characters keeps nodemailer's encoded words.
  expect(head).toMatch(/X-Long: k="a+";\r\n b="c+"/);
  expect(fields.find((f) => f.startsWith("x-unbroken:"))).toMatch(
    /^x-unbroken: =\?UTF-8\?Q\?=22x+\?=/,
  );
  expect(head.split("\r\n").every((line) => line.length <= 998)).toBe(true);
  expect(fields).toContain("x-accent: =?UTF-8?Q?ol=C3=A1_=22mundo=22?=");
  // Msg-ids keep nodemailer's angle brackets.
  expect(fields).toContain("in-reply-to: <parent@acme.dev>");
  expect(fields).toContain("references: <root@acme.dev> <parent@acme.dev>");
});

it("sends an attachment's bare media type and charset: a declared name never reaches the MIME", async () => {
  const { ses, sends } = fakeSes("mid-attach-type");
  const content = Buffer.from("hello attachment").toString("base64");
  const emailId = await insertEmail(
    {
      attachments: await sealAttachments(
        [
          {
            filename: "notes.txt",
            content,
            contentType: "application/octet-stream; name=notes.txt; name=report.pdf",
          },
          {
            filename: "data.csv",
            content,
            contentType: 'text/csv; charset=utf-8; name="invoice.pdf"',
          },
        ],
        keyring,
      ),
    },
    "<p>Hi</p>",
  );
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  const lower = (sends[0]?.raw.toString("utf8") ?? "").toLowerCase();
  expect(lower).toContain("content-type: application/octet-stream; name=notes.txt");
  expect(lower).toContain("content-type: text/csv; charset=utf-8; name=data.csv");
  expect(lower).not.toContain("report.pdf");
  expect(lower).not.toContain("invoice.pdf");
});

it("an attachment with a content id ships inline beside the html that references it", async () => {
  const { ses, sends } = fakeSes("mid-inline");
  const content = Buffer.from("fake png bytes").toString("base64");
  const emailId = await insertEmail(
    {
      attachments: await sealAttachments(
        [{ content, contentType: "image/png", contentId: "logo-1" }],
        keyring,
      ),
    },
    `<img src="cid:logo-1">`,
  );
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  const lower = (sends[0]?.raw.toString("utf8") ?? "").toLowerCase();
  expect(lower).toContain("content-type: multipart/related");
  expect(lower).toContain("content-id: <logo-1>");
  expect(lower).toContain("content-disposition: inline");
});

it("a forwarded message without a content id ships as an attachment, not inline", async () => {
  const { ses, sends } = fakeSes("mid-eml");
  const content = Buffer.from("From: a@b.test\r\nSubject: original\r\n\r\nbody").toString("base64");
  const emailId = await insertEmail({
    attachments: await sealAttachments(
      [{ filename: "forwarded_message.eml", content, contentType: "message/rfc822" }],
      keyring,
    ),
  });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  const mime = sends[0]?.raw.toString("utf8") ?? "";
  expect(mime).toMatch(/Content-Type: message\/rfc822[\s\S]*?Content-Disposition: attachment/);
  expect(mime).not.toMatch(/Content-Disposition: inline/);
});

it("clickTracking on routes <a href> through /t/c and the token verifies to the original url", async () => {
  const { ses, sends } = fakeSes("mid-click-track");
  const url = "https://dest.test/landing?x=1";
  const emailId = await insertEmail({}, `<a href="${url}">click</a>`);
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://track.example.com/t/c/");
  // The raw destination is gone: it lives only inside the signed token.
  expect(mime).not.toContain("dest.test");
  const match = mime.match(/\/t\/c\/([A-Za-z0-9_.-]+)/);
  expect(match).not.toBeNull();
  expect(verifyClickToken(match?.[1] ?? "", trackingSecret)).toEqual({ emailId, teamId, url });
});

it("account mail ships untracked on a tracking domain and loses its body once SES holds it", async () => {
  const { ses, sends } = fakeSes("mid-system");
  const url = "https://app.example.com/reset-password?token=secret";
  const emailId = await insertEmail(
    { tags: { millionsend_system: "password_reset" } },
    `<a href="${url}">reset</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain(url);
  expect(mime).not.toContain("/t/c/");
  expect(mime).not.toContain("/t/o/");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("sent");
  expect(row?.bodyCiphertext).toBeNull();
  expect(row?.bodyWrappedDek).toBeNull();
  expect(row?.bodyPurgedAt).toBeInstanceOf(Date);
});

it("account mail without a credential ships untracked and keeps its body", async () => {
  const { ses, sends } = fakeSes("mid-system-notice");
  const url = "https://app.example.com/domains";
  const emailId = await insertEmail(
    { tags: { millionsend_system: "domain.verified" } },
    `<a href="${url}">domains</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain(url);
  expect(mime).not.toContain("/t/c/");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("sent");
  expect(row?.bodyCiphertext).not.toBeNull();
  expect(row?.bodyPurgedAt).toBeNull();
});

it("openTracking on injects the pixel; a custom subdomain sets the tracking host", async () => {
  const [both] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "both.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: true,
      trackingSubdomain: "track",
    })
    .returning({ id: schema.domains.id });
  if (!both) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-both");
  const emailId = await insertEmail(
    { domainId: both.id, from: "Both <a@both.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://fallback.test" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  // The custom subdomain host wins over the deployment default.
  expect(mime).toContain("https://track.both.dev/t/c/");
  expect(mime).not.toContain("fallback.test");
  const pixel = mime.match(/\/t\/o\/([A-Za-z0-9_.-]+)/);
  expect(pixel).not.toBeNull();
  expect(verifyOpenToken(pixel?.[1] ?? "", trackingSecret)).toEqual({ emailId });
});

// A deployment with no certificate for customer hostnames must not ship links
// through one, even for a subdomain stored while the feature was available —
// mail already sent cannot be recalled.
it("allowSubdomains false falls back to the deployment host, stored subdomain and all", async () => {
  const [branded] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "branded.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: true,
      trackingSubdomain: "track",
    })
    .returning({ id: schema.domains.id });
  if (!branded) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-branded");
  const emailId = await insertEmail(
    { domainId: branded.id, from: "Branded <a@branded.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: {
      secretKey: trackingSecret,
      defaultBaseUrl: "https://fallback.test",
      allowSubdomains: false,
    },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://fallback.test/t/c/");
  expect(mime).not.toContain("track.branded.dev");
  // Tracking itself still works — only the host changed.
  const pixel = mime.match(/\/t\/o\/([A-Za-z0-9_.-]+)/);
  expect(verifyOpenToken(pixel?.[1] ?? "", trackingSecret)).toEqual({ emailId });
});

it("both toggles off ships the raw link and no pixel (clean links)", async () => {
  const [clean] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "clean.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: false,
      openTracking: false,
    })
    .returning({ id: schema.domains.id });
  if (!clean) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-clean");
  const emailId = await insertEmail(
    { domainId: clean.id, from: "Clean <a@clean.dev>" },
    `<a href="https://dest.test/keepme">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("dest.test/keepme");
  expect(mime).not.toContain("/t/c/");
  expect(mime).not.toContain("/t/o/");
});

it("click on leaves an unexpanded {{{UNSUBSCRIBE_URL}}} intact", async () => {
  const { ses, sends } = fakeSes("mid-unsub-token");
  const emailId = await insertEmail(
    {},
    `<a href="{{{UNSUBSCRIBE_URL}}}">unsub</a><a href="https://dest.test/y">y</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("{{{UNSUBSCRIBE_URL}}}");
  expect(mime).toContain("/t/c/");
});

it("broadcast: an already-expanded in-body unsubscribe link is NOT click-wrapped, but ordinary links are", async () => {
  const [ct] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "ct.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
    })
    .returning({ id: schema.domains.id });
  if (!ct) throw new Error("domain insert failed");

  // send-broadcast substitutes {{{UNSUBSCRIBE_URL}}} to the real URL before
  // encryption; by send-time no {{{-token remains to guard it.
  const unsubUrl = "https://app.example.com/unsubscribe/Zm9v.YmFy";
  const { ses, sends } = fakeSes("mid-unsub-body");
  const contactId = await insertContact("tracking-unsub@example.com");
  const emailId = await insertEmail(
    {
      domainId: ct.id,
      from: "CT <a@ct.dev>",
      broadcastId: null,
      contactId,
      to: ["tracking-unsub@example.com"],
    },
    `<a href="${unsubUrl}">Unsubscribe</a><a href="https://dest.test/read">read</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://track.example.com" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");

  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  // The visible unsubscribe link survives verbatim — no /t/c hop, no bogus
  // click. Wrapping would fold the raw URL into a signed token, so its literal
  // presence proves it was left untouched.
  expect(mime).toContain(unsubUrl);
  expect(mime).not.toMatch(/t\/c\/[^"']*unsubscribe/);
  // The ordinary link is still wrapped.
  expect(mime).toContain("https://track.example.com/t/c/");
  expect(mime).not.toContain("dest.test/read");
  // RFC 8058 header still points at the unsubscribe URL (unfold header folding).
  const headers = mime.replace(/\r\n[ \t]/g, "").toLowerCase();
  expect(headers).toContain("list-unsubscribe:<https://app.example.com/unsubscribe/");
});

it("tracking on with no base url and no subdomain fails loudly", async () => {
  const { ses, sends } = fakeSes();
  const emailId = await insertEmail({}, `<a href="https://dest.test/z">z</a>`);
  const deps: SendDeps = { keyring, ses, tracking: { secretKey: trackingSecret } };
  await expect(sendEmail(db, deps, { emailId })).rejects.toThrow(/APP_BASE_URL/);
  // Failed before the claim: nothing was sent and the row stays queued.
  expect(sends).toHaveLength(0);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued");
  expect(row?.sentAt).toBeNull();
});

it("token bucket setRate re-paces the existing bucket", async () => {
  const bucket = createTokenBucket(1);
  await bucket.take(); // consumes the single initial token
  // At 1/s the next 10 takes would need ~10s; at 1000/s they refill almost
  // instantly. A generous bound keeps this robust on slow CI.
  bucket.setRate(1000);
  const start = Date.now();
  for (let i = 0; i < 10; i++) await bucket.take();
  expect(Date.now() - start).toBeLessThan(2000);
});

// A tracking host shared by every tenant is what ad blockers learn to block,
// so a deployment may require the domain's own subdomain — links then ship
// clean rather than through the shared host.
it("requireBrandedHost ships clean links when the domain has no subdomain", async () => {
  const [untracked] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "untracked.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: true,
    })
    .returning({ id: schema.domains.id });
  if (!untracked) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-untracked");
  const emailId = await insertEmail(
    { domainId: untracked.id, from: "Untracked <a@untracked.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: {
      secretKey: trackingSecret,
      defaultBaseUrl: "https://fallback.test",
      requireBrandedHost: true,
    },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://dest.test/a");
  expect(mime).not.toContain("/t/c/");
  expect(mime).not.toContain("/t/o/");
  expect(mime).not.toContain("fallback.test");
});

it("requireBrandedHost still tracks through the domain's own subdomain", async () => {
  const [own] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "ownhost.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: false,
      trackingSubdomain: "track",
    })
    .returning({ id: schema.domains.id });
  if (!own) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-own");
  const emailId = await insertEmail(
    { domainId: own.id, from: "Own <a@ownhost.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: {
      secretKey: trackingSecret,
      defaultBaseUrl: "https://fallback.test",
      requireBrandedHost: true,
    },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://track.ownhost.dev/t/c/");
  expect(mime).not.toContain("fallback.test");
});

// A subdomain whose CNAME has not resolved (its 72h clock still armed) would
// rewrite every link to a dead host, so the domain counts as having none
// until a DNS check clears the clock.
it("an unresolved tracking subdomain ships clean links under requireBrandedHost", async () => {
  const [unresolved] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "unresolved.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: false,
      trackingSubdomain: "track",
      trackingSubdomainSetAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!unresolved) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-unresolved");
  const emailId = await insertEmail(
    { domainId: unresolved.id, from: "Pending <a@unresolved.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: {
      secretKey: trackingSecret,
      defaultBaseUrl: "https://fallback.test",
      requireBrandedHost: true,
    },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://dest.test/a");
  expect(mime).not.toContain("track.unresolved.dev");
  expect(mime).not.toContain("/t/c/");
});

it("an unresolved tracking subdomain falls back to the shared host where one is allowed", async () => {
  const [unresolved] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "pendingsub.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      clickTracking: true,
      openTracking: false,
      trackingSubdomain: "track",
      trackingSubdomainSetAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!unresolved) throw new Error("domain insert failed");
  const { ses, sends } = fakeSes("mid-pendingsub");
  const emailId = await insertEmail(
    { domainId: unresolved.id, from: "Pending <a@pendingsub.dev>" },
    `<a href="https://dest.test/a">go</a>`,
  );
  const deps: SendDeps = {
    keyring,
    ses,
    tracking: { secretKey: trackingSecret, defaultBaseUrl: "https://fallback.test" },
  };
  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  const mime = unwrapQp(sends[0]?.raw.toString("utf8") ?? "");
  expect(mime).toContain("https://fallback.test/t/c/");
  expect(mime).not.toContain("track.pendingsub.dev");
});

it("a permanent SES refusal fails the email with an event instead of retrying", async () => {
  const ses: SesSender = {
    async sendRaw() {
      throw Object.assign(new Error("Email address is not verified"), { name: "MessageRejected" });
    },
  };
  const emailId = await insertEmail();
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("failed");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("failed");
  expect(row?.sentAt).toBeNull();
  const events = await db
    .select()
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, emailId));
  expect(events.map((e) => [e.type, e.data?.reason])).toEqual([["failed", "ses_MessageRejected"]]);
});

it("an unverified sending domain fails the email terminally, before any decrypt or SES call", async () => {
  const { ses, sends } = fakeSes();
  const [pending] = await db
    .insert(schema.domains)
    .values({ teamId, name: "pending.dev", region: "us-east-1", status: "pending" })
    .returning({ id: schema.domains.id });
  const emailId = await insertEmail({
    domainId: pending?.id,
    // Undecryptable body: a decrypt before the domain gate would throw here.
    bodyCiphertext: Buffer.from("garbage"),
  });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("failed");
  expect(sends).toHaveLength(0);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("failed");
});

it("a transactional row re-checks suppression at send time: hits are stripped, an empty to refuses", async () => {
  const { ses, sends } = fakeSes("mid-strip");
  await db
    .insert(schema.suppressions)
    .values({
      teamId,
      email: "gone@example.com",
      emailHash: hashRecipient("gone@example.com"),
      reason: "hard_bounce",
    })
    .onConflictDoNothing();

  const stripped = await insertEmail({
    to: ["ok@example.com", "gone@example.com"],
    cc: ["gone@example.com"],
  });
  expect(await sendEmail(db, { keyring, ses }, { emailId: stripped })).toBe("sent");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, stripped));
  expect(row?.to).toEqual(["ok@example.com"]);
  expect(row?.cc).toEqual([]);
  expect(sends[0]?.raw.toString()).not.toContain("gone@example.com");

  const refused = await insertEmail({ to: ["gone@example.com"] });
  expect(await sendEmail(db, { keyring, ses }, { emailId: refused })).toBe("suppressed");
  expect(sends).toHaveLength(1);
});

it("a topic row re-checks opt-outs at send time: opted-out recipients are stripped, an empty to refuses", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Late tx opt-out", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const optedOut = await insertContact("tx-optout@example.com");
  const unsubscribed = await insertContact("tx-global@example.com");
  await insertContact("tx-stays@example.com");
  const stripped = await insertEmail({
    topicId: topic.id,
    to: ["tx-stays@example.com", "tx-optout@example.com"],
    cc: ["Global <tx-global@example.com>"],
  });
  const refused = await insertEmail({ topicId: topic.id, to: ["tx-optout@example.com"] });
  await db.insert(schema.suppressions).values({
    teamId,
    email: "tx-bounced@example.com",
    emailHash: hashRecipient("tx-bounced@example.com"),
    reason: "hard_bounce",
  });
  const bounced = await insertEmail({ topicId: topic.id, to: ["tx-bounced@example.com"] });
  // The list alone doesn't empty this one's `to`: the opt-out names the reason.
  const mixed = await insertEmail({
    topicId: topic.id,
    to: ["tx-bounced@example.com", "tx-optout@example.com"],
  });
  // Both opt-outs land after accept: a topic override and a global unsubscribe.
  await db
    .insert(schema.contactTopicSubscriptions)
    .values({ contactId: optedOut, topicId: topic.id, subscribed: false });
  await db
    .update(schema.contacts)
    .set({ unsubscribed: true, unsubscribedAt: new Date() })
    .where(eq(schema.contacts.id, unsubscribed));

  const { ses, sends } = fakeSes("mid-topic-strip");
  expect(await sendEmail(db, { keyring, ses }, { emailId: stripped })).toBe("sent");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, stripped));
  expect(row?.to).toEqual(["tx-stays@example.com"]);
  expect(row?.cc).toEqual([]);
  const mime = sends[0]?.raw.toString() ?? "";
  expect(mime).not.toContain("tx-optout@example.com");
  expect(mime).not.toContain("tx-global@example.com");

  for (const [emailId, reason] of [
    [refused, "topic_unsubscribed"],
    [bounced, "recipient_suppressed"],
    [mixed, "topic_unsubscribed"],
  ] as const) {
    expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("suppressed");
    const [event] = await db
      .select()
      .from(schema.emailEvents)
      .where(eq(schema.emailEvents.emailId, emailId));
    expect(event).toMatchObject({ type: "suppressed", data: { reason } });
  }
  expect(sends).toHaveLength(1);
});

it("an opt-out that lands while the send waits for its rate token strips the row and hands it back", async () => {
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId, name: "Mid-send opt-out", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  const contactId = await insertContact("mid-optout@example.com");
  const emailId = await insertEmail({
    topicId: topic.id,
    to: ["mid-stays@example.com", "mid-optout@example.com"],
  });
  const { ses, sends } = fakeSes("mid-recheck");
  const rescheduled: string[] = [];
  const deps: SendDeps = {
    keyring,
    ses,
    // The rate wait sits between the first eligibility check and the pre-claim re-check.
    throttle: async () => {
      await db
        .insert(schema.contactTopicSubscriptions)
        .values({ contactId, topicId: topic.id, subscribed: false })
        .onConflictDoNothing();
    },
    reschedule: async (id) => {
      rescheduled.push(id);
    },
  };

  // The MIME was built before the opt-out and still names the recipient.
  expect(await sendEmail(db, deps, { emailId })).toBe("deferred");
  expect(sends).toHaveLength(0);
  expect(rescheduled).toEqual([emailId]);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.to).toEqual(["mid-stays@example.com"]);
  expect(row?.sentAt).toBeNull();

  expect(await sendEmail(db, deps, { emailId })).toBe("sent");
  expect(sends[0]?.raw.toString()).not.toContain("mid-optout@example.com");
});

it("the send-rate token is taken only after every check that can still skip the row", async () => {
  const { ses } = fakeSes();
  let throttled = 0;
  const throttle = async () => {
    throttled += 1;
  };
  // Not in queued state: never reaches the bucket.
  const parked = await insertEmail({ latestStatus: "queued_quota" });
  expect(await sendEmail(db, { keyring, ses, throttle }, { emailId: parked })).toBe("skipped");
  expect(throttled).toBe(0);
  const emailId = await insertEmail();
  expect(await sendEmail(db, { keyring, ses, throttle }, { emailId })).toBe("sent");
  expect(throttled).toBe(1);
});

it("the rate bucket and the quota gate are asked for the domain's region", async () => {
  const { ses } = fakeSes("mid-region-controls");
  const throttled: (string | undefined)[] = [];
  const gated: (string | undefined)[] = [];
  const deps: SendDeps = {
    keyring,
    ses,
    throttle: async (region) => {
      throttled.push(region);
    },
    sesQuota: {
      exhausted: (region) => {
        gated.push(region);
        return false;
      },
      refresh: async () => false,
    },
  };
  expect(await sendEmail(db, deps, { emailId: await insertEmail() })).toBe("sent");
  expect(throttled).toEqual(["us-east-1"]);
  expect(gated).toEqual(["us-east-1"]);
  // A parked region parks the row before any eligibility read or body decrypt.
  const parked = await insertEmail();
  deps.sesQuota = { exhausted: () => true, refresh: async () => true };
  expect(await sendEmail(db, deps, { emailId: parked })).toBe("parked");
  expect(throttled).toHaveLength(1);
});

async function insightsFor(emailId: string) {
  const [row] = await db
    .select()
    .from(schema.emailInsights)
    .where(eq(schema.emailInsights.emailId, emailId));
  return row;
}

it("an API send writes an emailId-keyed insights row after the accept", async () => {
  const { ses } = fakeSes("mid-insights");
  const emailId = await insertEmail({}, "<p>hello there</p>", "hello there in plain text");
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");

  const row = await insightsFor(emailId);
  expect(row?.broadcastId).toBeNull();
  expect(row?.teamId).toBe(teamId);
  expect(row?.scoreVersion).toBe(1);
  expect(row?.checks.length).toBeGreaterThan(15);
  expect(row?.scoreTenths).toBeGreaterThan(0);
  expect(row?.scoreTenths).toBeLessThanOrEqual(100);
  expect(row?.htmlSizeBytes).toBeGreaterThan(0);
  expect(row?.mimeSizeBytes).toBeGreaterThan(0);
  expect(row?.checks.find((c) => c.id === "plain_text")?.status).toBe("pass");
});

it("a broadcast fan-out writes exactly one broadcastId-keyed insights row", async () => {
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "news" })
    .returning({ id: schema.broadcasts.id });
  if (!broadcast) throw new Error("broadcast insert failed");
  const unsubscribe = { secretKey: randomBytes(32), baseUrl: "https://app.example.com" };
  let insightsInserts = 0;
  const countingDb = new Proxy(db as object, {
    get(target, prop) {
      if (prop === "insert") {
        return (table: unknown) => {
          if (table === schema.emailInsights) insightsInserts += 1;
          return (target as Db).insert(table as never);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? (v as () => unknown).bind(target) : v;
    },
  }) as Db;
  for (const addr of ["ins-a@example.com", "ins-b@example.com"]) {
    const contactId = await insertContact(addr);
    const emailId = await insertEmail({ broadcastId: broadcast.id, contactId, to: [addr] });
    const deps: SendDeps = { keyring, ses: fakeSes(`mid-ins-bc-${addr}`).ses, unsubscribe };
    expect(await sendEmail(countingDb, deps, { emailId })).toBe("sent");
  }

  const rows = await db
    .select()
    .from(schema.emailInsights)
    .where(eq(schema.emailInsights.broadcastId, broadcast.id));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.emailId).toBeNull();
  expect(rows[0]?.marketing).toBe(true);
  // The second fan-out send must skip the engine + insert on the point-read.
  expect(insightsInserts).toBe(1);
});

it("an insights insert failure never fails the accepted send", async () => {
  const { ses } = fakeSes("mid-ins-fail");
  const emailId = await insertEmail();
  const failingDb = new Proxy(db as object, {
    get(target, prop) {
      if (prop === "insert") {
        return (table: unknown) => {
          if (table === schema.emailInsights) throw new Error("insights insert down");
          return (target as Db).insert(table as never);
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? (v as () => unknown).bind(target) : v;
    },
  }) as Db;

  expect(await sendEmail(failingDb, { keyring, ses }, { emailId })).toBe("sent");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("sent");
  expect(row?.sesMessageId).toBe("mid-ins-fail");
  expect(await insightsFor(emailId)).toBeUndefined();
});

it("tracking off with no text part surfaces a plain_text fail in insights", async () => {
  const [quiet] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "quiet.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!quiet) throw new Error("domain insert failed");
  const { ses } = fakeSes("mid-ins-notext");
  const emailId = await insertEmail(
    { domainId: quiet.id, from: "Quiet <a@quiet.dev>" },
    "<p>html only, no text alternative</p>",
    null,
  );
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");

  const row = await insightsFor(emailId);
  expect(row?.checks.find((c) => c.id === "plain_text")?.status).toBe("fail");
  expect(row?.checks.find((c) => c.id === "tracking_unbranded")?.status).toBe("pass");
  expect(row?.scoreTenths).toBeLessThanOrEqual(90);
});

it("a transactional send is non-marketing and its marketing-only checks are not applicable", async () => {
  const { ses } = fakeSes("mid-ins-tx");
  const emailId = await insertEmail({}, "<p>your receipt</p>", "your receipt in plain text");
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");

  const row = await insightsFor(emailId);
  expect(row?.marketing).toBe(false);
  const marketingOnly = [
    "list_unsubscribe",
    "visible_unsubscribe",
    "no_reply_from",
    "attachments_marketing",
    "root_domain_send",
  ];
  for (const id of marketingOnly) {
    expect(row?.checks.find((c) => c.id === id)?.status).toBe("not_applicable");
  }
});

it("a body sealed for one row refuses to open on another: copied columns fail the send", async () => {
  const { ses, sends } = fakeSes("mid-bound");
  const idA = randomUUID();
  const sealed = await encryptEmailBody({ html: null, text: "for A" }, keyring, {
    teamId,
    rowId: idA,
  });
  const bound = {
    bodyCiphertext: sealed.ciphertext,
    bodyIv: sealed.iv,
    bodyWrappedDek: sealed.wrappedDek,
    bodyKeyVersion: sealed.keyVersion,
  };
  await insertEmail({ id: idA, ...bound });
  const idB = await insertEmail(bound);

  expect(await sendEmail(db, { keyring, ses }, { emailId: idB })).toBe("failed");
  expect(sends).toHaveLength(0);
  const [rowB] = await db.select().from(schema.emails).where(eq(schema.emails.id, idB));
  expect(rowB?.latestStatus).toBe("failed");
  const events = await db
    .select({ data: schema.emailEvents.data })
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, idB));
  expect(events.map((e) => e.data?.reason)).toEqual(["body_unreadable"]);

  expect(await sendEmail(db, { keyring, ses }, { emailId: idA })).toBe("sent");
  expect(sends[0]?.raw.toString()).toContain("for A");
});

it("names the team's SES tenant only once the domain's resources are associated", async () => {
  const [tenantDomain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "tenant.dev",
      region: "sa-east-1",
      status: "verified",
      verifiedAt: new Date(),
      sesTenantAssociatedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  if (!tenantDomain) throw new Error("domain insert failed");
  await db.update(schema.teams).set({ sesTenantName: teamId }).where(eq(schema.teams.id, teamId));

  const { ses, sends } = fakeSes("mid-tenant");
  const emailId = await insertEmail({ domainId: tenantDomain.id, from: "Acme <a@tenant.dev>" });
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  expect(sends[0]?.tenantName).toBe(teamId);
  expect(sends[0]?.region).toBe("sa-east-1");

  // Same team, but the suite's original domain is unassociated: SES would reject
  // a tenant send for it, so the tenant stays off the wire.
  const plain = fakeSes("mid-plain");
  const plainId = await insertEmail();
  expect(await sendEmail(db, { keyring, ses: plain.ses }, { emailId: plainId })).toBe("sent");
  expect(plain.sends[0]?.tenantName).toBeUndefined();
});

it("holds the mail of a team SES stopped instead of failing it, and says which team and region", async () => {
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "stopped.dev",
      region: "sa-east-1",
      status: "verified",
      verifiedAt: new Date(),
      sesTenantAssociatedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  await db.update(schema.teams).set({ sesTenantName: teamId }).where(eq(schema.teams.id, teamId));
  let calls = 0;
  const ses: SesSender = {
    async sendRaw() {
      calls += 1;
      throw Object.assign(
        new Error("Sending disabled for arn:aws:ses:sa-east-1:123456789012:tenant/t/tn-1"),
        { name: "MessageRejected" },
      );
    },
  };
  const told: unknown[] = [];
  const tenantStopped = async (...args: unknown[]) => void told.push(args);
  const emailId = await insertEmail({ domainId: domain?.id, from: "Acme <a@stopped.dev>" });
  expect(await sendEmail(db, { keyring, ses, tenantStopped }, { emailId })).toBe("parked");
  const read = async (id: string) =>
    (await db.select().from(schema.emails).where(eq(schema.emails.id, id)))[0];
  expect(await read(emailId)).toMatchObject({
    latestStatus: "queued_quota",
    sentAt: null,
    parkReason: null,
  });
  expect(told).toEqual([[teamId, "sa-east-1"]]);

  // Once the pause is on record, the next email waits without asking SES.
  await db.insert(schema.sesTenantPauses).values({ teamId, region: "sa-east-1" });
  const next = await insertEmail({ domainId: domain?.id, from: "Acme <a@stopped.dev>" });
  expect(await sendEmail(db, { keyring, ses, tenantStopped }, { emailId: next })).toBe("parked");
  expect(calls).toBe(1);
  await db.delete(schema.sesTenantPauses).where(eq(schema.sesTenantPauses.teamId, teamId));
});

it("drops the tenant when the send's configuration set is not the one associated", async () => {
  const [drifted] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "drift.dev",
      region: "sa-east-1",
      status: "verified",
      verifiedAt: new Date(),
      sesTenantAssociatedAt: new Date(),
      sesTenantConfigSet: "old-set",
    })
    .returning({ id: schema.domains.id });
  if (!drifted) throw new Error("domain insert failed");
  await db.update(schema.teams).set({ sesTenantName: teamId }).where(eq(schema.teams.id, teamId));
  const { ses, sends } = fakeSes("mid-drift");
  const emailId = await insertEmail({ domainId: drifted.id, from: "Acme <a@drift.dev>" });
  expect(
    await sendEmail(db, { keyring, ses, defaultConfigurationSet: "millionsend" }, { emailId }),
  ).toBe("sent");
  expect(sends[0]?.configurationSetName).toBe("millionsend");
  expect(sends[0]?.tenantName).toBeUndefined();
  // Once the association matches the set in force, the tenant rides along.
  await db
    .update(schema.domains)
    .set({ sesTenantConfigSet: "millionsend" })
    .where(eq(schema.domains.id, drifted.id));
  const again = fakeSes("mid-drift-2");
  const secondId = await insertEmail({ domainId: drifted.id, from: "Acme <a@drift.dev>" });
  expect(
    await sendEmail(
      db,
      { keyring, ses: again.ses, defaultConfigurationSet: "millionsend" },
      { emailId: secondId },
    ),
  ).toBe("sent");
  expect(again.sends[0]?.tenantName).toBe(teamId);
});

it("parks the email as queued_quota when SES refuses for its daily quota", async () => {
  const emailId = await insertEmail();
  await db
    .insert(schema.usageCounters)
    .values({ teamId, day: utcDay(Date.now()), accepted: 5 })
    .onConflictDoUpdate({
      target: [schema.usageCounters.teamId, schema.usageCounters.day],
      set: { accepted: 5 },
    });
  const ses: SesSender = {
    async sendRaw() {
      throw Object.assign(new Error("Daily message quota exceeded"), {
        name: "TooManyRequestsException",
      });
    },
  };
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("parked");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued_quota");
  expect(row?.sentAt).toBeNull();
  const [counter] = await db
    .select({ accepted: schema.usageCounters.accepted })
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.teamId, teamId));
  // One reservation handed back for the drain to take again.
  expect(counter?.accepted).toBe(4);
});

it("hands back one reservation per recipient when it parks, as the drain charges them", async () => {
  const emailId = await insertEmail({
    to: ["a@example.org", "b@example.org"],
    cc: ["c@example.org", "A@example.org"],
  });
  await db
    .insert(schema.usageCounters)
    .values({ teamId, day: utcDay(Date.now()), accepted: 5 })
    .onConflictDoUpdate({
      target: [schema.usageCounters.teamId, schema.usageCounters.day],
      set: { accepted: 5 },
    });
  const ses: SesSender = {
    async sendRaw() {
      throw Object.assign(new Error("Daily message quota exceeded"), {
        name: "TooManyRequestsException",
      });
    },
  };
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("parked");
  const [counter] = await db
    .select({ accepted: schema.usageCounters.accepted })
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.teamId, teamId));
  expect(counter?.accepted).toBe(2);
});

it("a rate refusal with quota headroom stays a retry; the same refusal at the ceiling parks", async () => {
  const rate = () =>
    Object.assign(new Error("Maximum sending rate exceeded"), {
      name: "TooManyRequestsException",
    });
  const ses: SesSender = {
    async sendRaw() {
      throw rate();
    },
  };
  let full = false;
  const sesQuota = { exhausted: () => false, refresh: async () => full };

  const retried = await insertEmail();
  await expect(sendEmail(db, { keyring, ses, sesQuota }, { emailId: retried })).rejects.toThrow(
    "Maximum sending rate exceeded",
  );
  const [stillQueued] = await db.select().from(schema.emails).where(eq(schema.emails.id, retried));
  expect(stillQueued?.latestStatus).toBe("queued");
  expect(stillQueued?.sentAt).toBeNull();

  full = true;
  const parked = await insertEmail();
  expect(await sendEmail(db, { keyring, ses, sesQuota }, { emailId: parked })).toBe("parked");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, parked));
  expect(row?.latestStatus).toBe("queued_quota");
});

it("holds a send before SES while the account sits at its quota", async () => {
  const { ses, sends } = fakeSes();
  const emailId = await insertEmail();
  const sesQuota = { exhausted: () => true, refresh: async () => true };
  expect(await sendEmail(db, { keyring, ses, sesQuota }, { emailId })).toBe("parked");
  expect(sends).toHaveLength(0);
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued_quota");
});

it("parks a suspended team's mail before SES, and a paused team's broadcast rows only", async () => {
  const { ses, sends } = fakeSes("hold-mid");
  const hold = (patch: Partial<typeof schema.teams.$inferInsert>) =>
    db.update(schema.teams).set(patch).where(eq(schema.teams.id, teamId));
  await hold({ suspendedAt: new Date(), suspensionReason: "manual" });
  const emailId = await insertEmail();
  expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("parked");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, emailId));
  expect(row?.latestStatus).toBe("queued_quota");
  expect(sends).toHaveLength(0);

  await hold({
    suspendedAt: null,
    suspensionReason: null,
    broadcastsPausedByOperatorAt: new Date(),
  });
  // Transactional mail still leaves under a broadcast pause; broadcast rows wait.
  expect(await sendEmail(db, { keyring, ses }, { emailId: await insertEmail() })).toBe("sent");
  const [bc] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "s", html: "<p>x</p>" })
    .returning({ id: schema.broadcasts.id });
  const held = await insertEmail({ broadcastId: bc?.id });
  expect(await sendEmail(db, { keyring, ses }, { emailId: held })).toBe("parked");
  expect(sends).toHaveLength(1);
  await hold({ broadcastsPausedByOperatorAt: null });
});

it("parks a paused team's queued rows before SES, broadcast ones too, drip or not; the system team is never held", async () => {
  const { ses, sends } = fakeSes("pause-mid");
  const paused = await createTeam(db, "paused-team");
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId: paused,
      name: "paused.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  const own = { teamId: paused, domainId: domain?.id, from: "P <p@paused.dev>" };
  // 10% hard bounces over 200 sends: past the volume floor and the event minimum.
  await db
    .insert(schema.usageCounters)
    .values({ teamId: paused, day: utcDay(), sent: 200, hardBounced: 20 });

  const transactional = await insertEmail(own);
  expect(await sendEmail(db, { keyring, ses }, { emailId: transactional })).toBe("parked");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, transactional));
  expect(row?.latestStatus).toBe("queued_quota");
  expect(sends).toHaveLength(0);

  const [bc] = await db
    .insert(schema.broadcasts)
    .values({ teamId: paused, from: "P <p@paused.dev>", subject: "s", html: "<p>x</p>" })
    .returning({ id: schema.broadcasts.id });
  for (const scheduledAt of [null, new Date(Date.now() - 1000)]) {
    const bulk = await insertEmail({ ...own, broadcastId: bc?.id, scheduledAt });
    expect(await sendEmail(db, { keyring, ses }, { emailId: bulk })).toBe("parked");
    const [parked] = await db.select().from(schema.emails).where(eq(schema.emails.id, bulk));
    expect(parked?.latestStatus).toBe("queued_quota");
  }
  // A stopped broadcast's row still ends canceled; parked, no sweep would reach it.
  const [stopped] = await db
    .insert(schema.broadcasts)
    .values({ teamId: paused, from: "P <p@paused.dev>", subject: "s", status: "canceled" })
    .returning({ id: schema.broadcasts.id });
  const late = await insertEmail({ ...own, broadcastId: stopped?.id });
  expect(await sendEmail(db, { keyring, ses }, { emailId: late })).toBe("canceled");
  expect(sends).toHaveLength(0);

  await db.update(schema.teams).set({ plan: "system" }).where(eq(schema.teams.id, paused));
  const system = fakeSes("pause-mid-system");
  expect(
    await sendEmail(db, { keyring, ses: system.ses }, { emailId: await insertEmail(own) }),
  ).toBe("sent");
  expect(system.sends).toHaveLength(1);
});

it("a paused team off the System plan still sends its account mail; a customer's copy of the mark parks", async () => {
  const team = await createTeam(db, "paused-account-mail");
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId: team,
      name: "accounts.paused-account-mail.dev",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  const from = "Accounts <no-reply@accounts.paused-account-mail.dev>";
  const enqueued: string[] = [];
  const accept = {
    db,
    keyring,
    isCloud: false,
    enqueueEmailSend: async (id: string) => void enqueued.push(id),
  };
  // Accepted while the team is healthy: past the pause line accept refuses it.
  const customer = await acceptEmail(
    accept,
    {
      teamId: team,
      billing: {
        plan: "free",
        planQuota: null,
        planStatus: "none",
        currentPeriodStart: null,
        currentPeriodEnd: null,
        overageEnabled: false,
      },
      apiKeyId: null,
    },
    {
      from,
      to: ["r@example.com"],
      subject: "Reset your password",
      html: "<p>reset</p>",
      tags: { [SYSTEM_MAIL_TAG]: "password_reset" },
      domainId: domain?.id ?? null,
    },
  );
  if (!customer.ok) throw new Error(customer.reason);
  // 10% hard bounces over 200 sends: past the volume floor and the event minimum.
  const pastTheLine = { sent: 200, hardBounced: 20 };
  await db
    .insert(schema.usageCounters)
    .values({ teamId: team, day: utcDay(), ...pastTheLine })
    .onConflictDoUpdate({
      target: [schema.usageCounters.teamId, schema.usageCounters.day],
      set: pastTheLine,
    });
  // The team holds the sender's domain, so its account mail rides the pipeline into it.
  const raw = async () => {
    throw new Error("account mail left the pipeline");
  };
  expect(
    await sendSystemMail(
      { ...accept, raw },
      {
        from,
        to: "ada@example.com",
        subject: "Reset your password",
        html: "<p>reset</p>",
        text: "reset",
        kind: "password_reset",
      },
    ),
  ).toBe("pipeline");
  const account = enqueued.find((id) => id !== customer.id) ?? "";

  const { ses, sends } = fakeSes("pause-account-mail");
  expect(await sendEmail(db, { keyring, ses }, { emailId: account })).toBe("sent");
  expect(await sendEmail(db, { keyring, ses }, { emailId: customer.id })).toBe("parked");
  expect(sends.map((s) => s.emailId)).toEqual([account]);
  const [parked] = await db.select().from(schema.emails).where(eq(schema.emails.id, customer.id));
  expect(parked?.latestStatus).toBe("queued_quota");
});

it("a broadcast row parks on the bulk share or a held region; a transactional row only at the total, which the probe hears", async () => {
  const { ses, sends } = fakeSes("mid-share");
  const [bc] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "share", status: "sending" })
    .returning({ id: schema.broadcasts.id });
  const contactId = await insertContact("share@example.com");
  const bulk = await insertEmail({ broadcastId: bc?.id, contactId, to: ["share@example.com"] });
  const transactional = await insertEmail();
  const parked: (string | undefined)[] = [];
  const sent: (string | undefined)[] = [];
  const share = {
    exhausted: () => false,
    refresh: async () => false,
    bulkExhausted: () => true,
    noteTransactionalParked: (region?: string) => {
      parked.push(region);
    },
    noteBulkSent: (region?: string) => {
      sent.push(region);
    },
  };
  expect(await sendEmail(db, { keyring, ses, sesQuota: share }, { emailId: bulk })).toBe("parked");
  expect(await sendEmail(db, { keyring, ses, sesQuota: share }, { emailId: transactional })).toBe(
    "sent",
  );
  expect(parked).toEqual([]);
  expect(sent).toEqual([]);

  const heldContact = await insertContact("share-held@example.com");
  const held = await insertEmail({
    broadcastId: bc?.id,
    contactId: heldContact,
    to: ["share-held@example.com"],
  });
  // The region's pause holds this team's broadcasts.
  const paused = {
    ...share,
    bulkExhausted: () => false,
    paused: (_region: string | undefined, team: string) => team === teamId,
  };
  expect(await sendEmail(db, { keyring, ses, sesQuota: paused }, { emailId: held })).toBe("parked");

  // A pause that holds only other teams' broadcasts lets this team's go.
  const open = {
    ...share,
    bulkExhausted: () => false,
    paused: (_region: string | undefined, team: string) => team !== teamId,
  };
  const flowingContact = await insertContact("share-flow@example.com");
  const flowing = await insertEmail({
    broadcastId: bc?.id,
    contactId: flowingContact,
    to: ["share-flow@example.com"],
  });
  const second = fakeSes("mid-share-bulk");
  expect(
    await sendEmail(
      db,
      {
        keyring,
        ses: second.ses,
        sesQuota: open,
        unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
      },
      { emailId: flowing },
    ),
  ).toBe("sent");
  expect(sent).toEqual(["us-east-1"]);
  expect(sends).toHaveLength(1);
  expect(second.sends).toHaveLength(1);

  const full = { ...share, exhausted: () => true, refresh: async () => true };
  expect(
    await sendEmail(db, { keyring, ses, sesQuota: full }, { emailId: await insertEmail() }),
  ).toBe("parked");
  expect(parked).toEqual(["us-east-1"]);
});

it("parks a Free team's mail to a provider that reports complaints while the Free fuse is tripped, on Cloud only", async () => {
  const fuse = (trippedAt: Date | null) =>
    db
      .insert(schema.instanceSettings)
      .values({ id: 1, freeFuseTrippedAt: trippedAt, freeFuseComplaints: 3 })
      .onConflictDoUpdate({
        target: schema.instanceSettings.id,
        set: { freeFuseTrippedAt: trippedAt },
      });
  await fuse(new Date());
  const sent: string[] = [];
  const ses: SesSender = {
    async sendRaw(params) {
      sent.push(params.emailId);
      return { messageId: `fuse-${params.emailId}` };
    },
  };
  const cloud: SendDeps = { keyring, ses, isCloud: true };
  const outlook = await insertEmail({ to: ["r@outlook.com"] });
  expect(await sendEmail(db, cloud, { emailId: outlook })).toBe("parked");
  const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, outlook));
  expect(row).toMatchObject({ latestStatus: "queued_quota", parkReason: "fuse" });
  // A reporting provider in Bcc is enough.
  const bcc = await insertEmail({ to: ["r@gmail.com"], bcc: ["s@yahoo.com"] });
  expect(await sendEmail(db, cloud, { emailId: bcc })).toBe("parked");
  // Gmail and iCloud never report a complaint; account mail is the platform's own.
  const gmail = await insertEmail({ to: ["r@gmail.com"], cc: ["s@icloud.com"] });
  expect(await sendEmail(db, cloud, { emailId: gmail })).toBe("sent");
  const account = await insertEmail({
    to: ["r@outlook.com"],
    tags: { [SYSTEM_MAIL_TAG]: "password_reset" },
  });
  expect(await sendEmail(db, cloud, { emailId: account })).toBe("sent");
  // Self-hosted there is no fuse, and on Cloud a paid team's mail never waits on it.
  const selfHosted = await insertEmail({ to: ["r@outlook.com"] });
  expect(await sendEmail(db, { keyring, ses }, { emailId: selfHosted })).toBe("sent");
  await db.update(schema.teams).set({ plan: "pro" }).where(eq(schema.teams.id, teamId));
  const paid = await insertEmail({ to: ["r@outlook.com"] });
  expect(await sendEmail(db, cloud, { emailId: paid })).toBe("sent");
  await db.update(schema.teams).set({ plan: "free" }).where(eq(schema.teams.id, teamId));
  await fuse(null);
  expect(sent).toEqual([gmail, account, selfHosted, paid]);
});

it("a row of a canceled broadcast is canceled, not sent", async () => {
  const { ses, sends } = fakeSes("mid-canceled");
  const [bc] = await db
    .insert(schema.broadcasts)
    .values({ teamId, from: "Acme <a@acme.dev>", subject: "stopped", status: "canceled" })
    .returning({ id: schema.broadcasts.id });
  const contactId = await insertContact("stopped@example.com");
  const emailId = await insertEmail({
    broadcastId: bc?.id,
    contactId,
    to: ["stopped@example.com"],
  });
  expect(
    await sendEmail(
      db,
      {
        keyring,
        ses,
        unsubscribe: { secretKey: randomBytes(32), baseUrl: "https://app.example.com" },
      },
      { emailId },
    ),
  ).toBe("canceled");
  expect(sends).toHaveLength(0);
  const [row] = await db
    .select({ status: schema.emails.latestStatus })
    .from(schema.emails)
    .where(eq(schema.emails.id, emailId));
  expect(row?.status).toBe("canceled");
  const events = await db
    .select({ id: schema.emailEvents.id })
    .from(schema.emailEvents)
    .where(eq(schema.emailEvents.emailId, emailId));
  expect(events).toHaveLength(0);
});

it("counts a send no recipient can report as a complaint only when every recipient is at such a provider", async () => {
  const team = await createTeam(db, "feedback-team");
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId: team,
      name: "feedback.example",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  const own = { teamId: team, domainId: domain?.id, from: "F <f@feedback.example>" };
  const send = async (over: Partial<typeof schema.emails.$inferInsert>) => {
    const { ses } = fakeSes(randomUUID());
    const emailId = await insertEmail({ ...own, ...over });
    expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  };
  await send({ to: ["Ana <ana@GMAIL.com>"], cc: ["b@icloud.com"], bcc: ["c@t-online.de"] });
  await send({ to: ["d@gmail.com"], cc: ["e@example.com"] });
  await send({ to: ["f@gmail.com"], bcc: ["g@example.com"] });
  // The day's row exists by now: this one counts through the upsert's update.
  await send({ to: ["h@me.com"] });
  const counters = await db
    .select({
      sent: schema.usageCounters.sent,
      sentNoFeedback: schema.usageCounters.sentNoFeedback,
    })
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.teamId, team));
  expect(counters).toEqual([{ sent: 4, sentNoFeedback: 2 }]);
});

it("adds a Free team's sends to its pool beside its own counters; simulator-only mail can draw no complaint", async () => {
  const owner = "u-send-pool";
  const team = await createTeam(db, "send-pool-team", { poolOwnerId: owner });
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId: team,
      name: "pool.example",
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
    })
    .returning({ id: schema.domains.id });
  const send = async (to: string[]) => {
    const { ses } = fakeSes(randomUUID());
    const emailId = await insertEmail({
      teamId: team,
      domainId: domain?.id,
      from: "P <p@pool.example>",
      to,
    });
    expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
  };
  await send(["r@outlook.com"]);
  await send(["success@simulator.amazonses.com"]);
  const counted = { sent: 2, sentNoFeedback: 1 };
  expect(
    await db
      .select({
        sent: schema.usageCounters.sent,
        sentNoFeedback: schema.usageCounters.sentNoFeedback,
      })
      .from(schema.usageCounters)
      .where(eq(schema.usageCounters.teamId, team)),
  ).toEqual([counted]);
  expect(
    await db
      .select({
        sent: schema.freePoolUsage.sent,
        sentNoFeedback: schema.freePoolUsage.sentNoFeedback,
      })
      .from(schema.freePoolUsage)
      .where(eq(schema.freePoolUsage.ownerId, owner)),
  ).toEqual([counted]);
});

it("tags a Free pool's sends with the pool for SES, and a paid or creator-less team's with none", async () => {
  const owner = "u-send-tag";
  const tagOf = async (team: string, slug?: string) => {
    const [domain] = slug
      ? await db
          .insert(schema.domains)
          .values({
            teamId: team,
            name: `${slug}.example`,
            region: "us-east-1",
            status: "verified",
            verifiedAt: new Date(),
          })
          .returning({ id: schema.domains.id })
      : [{ id: domainId }];
    const { ses, sends } = fakeSes(randomUUID());
    const emailId = await insertEmail({
      teamId: team,
      domainId: domain?.id,
      from: slug ? `T <t@${slug}.example>` : "Acme <a@acme.dev>",
      to: ["g@gmail.com"],
    });
    expect(await sendEmail(db, { keyring, ses }, { emailId })).toBe("sent");
    // The row keeps the tag the send carried, for the Free fuse.
    const [row] = await db
      .select({ poolOwnerId: schema.emails.poolOwnerId })
      .from(schema.emails)
      .where(eq(schema.emails.id, emailId));
    expect(row?.poolOwnerId ?? undefined).toBe(sends[0]?.poolOwnerId);
    return sends[0]?.poolOwnerId;
  };
  const pooled = await createTeam(db, "send-tag-free", { poolOwnerId: owner });
  const paid = await createTeam(db, "send-tag-paid", { poolOwnerId: owner });
  await db.update(schema.teams).set({ plan: "starter" }).where(eq(schema.teams.id, paid));
  expect(await tagOf(pooled, "send-tag-free")).toBe(owner);
  expect(await tagOf(paid, "send-tag-paid")).toBeUndefined();
  expect(await tagOf(teamId)).toBeUndefined();
});

describe("a Free pool's burst allowance", () => {
  const NOW = new Date("2026-09-03T12:00:00Z");
  const at = (refills: number, from = NOW) =>
    new Date(from.getTime() + refills * FREE_BURST_REFILL_MS);
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type Sender = { teamId: string; domainId: string | null; from: string };

  /** A Free team in `ownerId`'s pool, sending from a verified domain of its own. */
  const pooledTeam = async (slug: string, ownerId: string): Promise<Sender> => {
    const team = await createTeam(db, slug, { poolOwnerId: ownerId });
    const [domain] = await db
      .insert(schema.domains)
      .values({
        teamId: team,
        name: `${slug}.example`,
        region: "us-east-1",
        status: "verified",
        verifiedAt: new Date(),
      })
      .returning({ id: schema.domains.id });
    return { teamId: team, domainId: domain?.id ?? null, from: `P <p@${slug}.example>` };
  };

  /** One send attempt on a row, as the email.send job makes it on a Cloud worker. */
  const attempt = async (emailId: string, over: Partial<SendDeps> = {}) => {
    const { ses, sends } = fakeSes(randomUUID());
    const rescheduled: Date[] = [];
    const outcome = await sendEmail(
      db,
      {
        keyring,
        ses,
        freeBurst: bookFreeBurst,
        reschedule: async (_id, when) => {
          rescheduled.push(when);
        },
        ...over,
      },
      { emailId },
    );
    return { outcome, rescheduled, sends };
  };

  const send = async (
    from: Sender,
    email: Partial<typeof schema.emails.$inferInsert>,
    over: Partial<SendDeps> = {},
  ) => {
    const emailId = await insertEmail({ ...from, ...email });
    return { emailId, ...(await attempt(emailId, over)) };
  };

  const tatOf = async (ownerId: string) => {
    const [row] = await db
      .select({ tat: schema.freePoolBursts.tat })
      .from(schema.freePoolBursts)
      .where(eq(schema.freePoolBursts.ownerId, ownerId));
    return row?.tat;
  };

  it("sends the first FREE_BURST recipients at once and holds the next one queued for a refill", async () => {
    const team = await pooledTeam("burst-first", "u-burst-first");
    for (let i = 0; i < FREE_BURST; i++) {
      expect((await send(team, { to: [`r${i}@outlook.com`] })).outcome).toBe("sent");
    }
    const next = await send(team, { to: ["s@yahoo.com"] });
    expect(next.outcome).toBe("deferred");
    expect(next.rescheduled).toEqual([at(1)]);
    expect(next.sends).toHaveLength(0);
    const [row] = await db
      .select({ status: schema.emails.latestStatus, freeBurstAt: schema.emails.freeBurstAt })
      .from(schema.emails)
      .where(eq(schema.emails.id, next.emailId));
    expect(row).toEqual({ status: "queued", freeBurstAt: at(1) });
  });

  it("counts every recipient that can report a complaint, Bcc included, and none that cannot", async () => {
    const team = await pooledTeam("burst-bcc", "u-burst-bcc");
    const held = await send(team, {
      to: ["r@outlook.com"],
      cc: ["g@gmail.com", "success@simulator.amazonses.com"],
      bcc: Array.from({ length: 24 }, (_, i) => `b${i}@example.com`),
    });
    expect(held.outcome).toBe("deferred");
    const [row] = await db
      .select({ freeBurstAt: schema.emails.freeBurstAt })
      .from(schema.emails)
      .where(eq(schema.emails.id, held.emailId));
    expect(row?.freeBurstAt).toEqual(at(25 - FREE_BURST));
    // Its wake-up is a burst window away at most, short of the slot.
    expect(held.rescheduled).toEqual([at(FREE_BURST)]);
  });

  it("holds every Free team of one creator to one allowance", async () => {
    const first = await pooledTeam("burst-share-a", "u-burst-share");
    const second = await pooledTeam("burst-share-b", "u-burst-share");
    const tenAtOnce = Array.from({ length: FREE_BURST }, (_, i) => `r${i}@outlook.com`);
    expect((await send(first, { to: tenAtOnce })).outcome).toBe("sent");
    const next = await send(second, { to: ["s@outlook.com"] });
    expect(next.outcome).toBe("deferred");
    expect(next.rescheduled).toEqual([at(1)]);
  });

  it("never holds mail no recipient can report, account mail, the onboarding email, a paid or creator-less team's mail, or mail on a worker without the allowance", async () => {
    const team = await pooledTeam("burst-exempt", "u-burst-exempt");
    // Spent far ahead: any mail the allowance gated would wait.
    await bookFreeBurst(db, "u-burst-exempt", 50, NOW);
    const tat = await tatOf("u-burst-exempt");
    const reporting = { to: ["r@outlook.com"] };

    expect((await send(team, { to: ["g@gmail.com"], cc: ["a@icloud.com"] })).outcome).toBe("sent");
    expect((await send(team, { to: ["success@simulator.amazonses.com"] })).outcome).toBe("sent");
    expect(
      (await send(team, { ...reporting, tags: { [SYSTEM_MAIL_TAG]: "password_reset" } })).outcome,
    ).toBe("sent");
    const platform = "MillionSend <onboarding@ms.example>";
    expect(
      (
        await send({ ...team, domainId: null, from: platform }, reporting, {
          onboardingEmailFrom: platform,
        })
      ).outcome,
    ).toBe("sent");
    const paid = await pooledTeam("burst-paid", "u-burst-exempt");
    await db.update(schema.teams).set({ plan: "starter" }).where(eq(schema.teams.id, paid.teamId));
    expect((await send(paid, reporting)).outcome).toBe("sent");
    // The suite's team has no recorded creator, as on self-host.
    expect((await send({ teamId, domainId, from: "Acme <a@acme.dev>" }, reporting)).outcome).toBe(
      "sent",
    );
    expect((await send(team, reporting, { freeBurst: undefined })).outcome).toBe("sent");
    expect(await tatOf("u-burst-exempt")).toEqual(tat);
  });

  it("books a held row once: an early wake-up waits for the same slot, and the slot sends it", async () => {
    const team = await pooledTeam("burst-wake", "u-burst-wake");
    await bookFreeBurst(db, "u-burst-wake", FREE_BURST, NOW);
    const held = await send(team, { to: ["r@outlook.com"] });
    expect(held.rescheduled).toEqual([at(1)]);
    const tat = await tatOf("u-burst-wake");

    vi.setSystemTime(new Date(NOW.getTime() + FREE_BURST_REFILL_MS / 2));
    const early = await attempt(held.emailId);
    expect(early.outcome).toBe("deferred");
    expect(early.rescheduled).toEqual([at(1)]);

    vi.setSystemTime(at(1));
    const due = await attempt(held.emailId);
    expect(due.outcome).toBe("sent");
    expect(due.sends).toHaveLength(1);
    expect(await tatOf("u-burst-wake")).toEqual(tat);
  });

  it("wakes a waiting row within a burst window, so mail of a team that left Free goes then", async () => {
    const team = await pooledTeam("burst-upgrade", "u-burst-upgrade");
    // Spent far ahead: the next turn is hours away.
    await bookFreeBurst(db, "u-burst-upgrade", 5 * FREE_BURST, NOW);
    const held = await send(team, { to: ["r@outlook.com"] });
    expect(held.outcome).toBe("deferred");
    expect(held.rescheduled).toEqual([at(FREE_BURST)]);

    await db.update(schema.teams).set({ plan: "starter" }).where(eq(schema.teams.id, team.teamId));
    vi.setSystemTime(at(FREE_BURST));
    const woke = await attempt(held.emailId);
    expect(woke.outcome).toBe("sent");
    expect(woke.sends).toHaveLength(1);
  });

  /** One attempt per row, in order, all at the current instant. */
  const attemptAll = async (ids: readonly string[], over: Partial<SendDeps> = {}) => {
    const results = [];
    for (const id of ids) results.push(await attempt(id, over));
    return results;
  };
  const outcomes = (results: { outcome: string }[]) => results.map((r) => r.outcome);
  const WAITING = 5;
  /** The slots of the WAITING rows past a fresh burst at `from`: one refill apart. */
  const paced = (from: Date) => Array.from({ length: WAITING }, (_, i) => at(i + 1, from));

  it("books anew a row parked past its slot: the drain's release goes out as a fresh burst, not all at once", async () => {
    const team = await pooledTeam("burst-park", "u-burst-park");
    const ids: string[] = [];
    for (let i = 0; i < 2 * FREE_BURST + WAITING; i++) {
      ids.push(await insertEmail({ ...team, to: [`r${i}@outlook.com`] }));
    }
    expect(outcomes(await attemptAll(ids)).filter((o) => o === "sent")).toHaveLength(FREE_BURST);
    // Each held row wakes at its slot to find SES out of sends: parked, its slot kept.
    const held = ids.slice(FREE_BURST);
    vi.setSystemTime(at(held.length));
    const sesQuota = { exhausted: () => true, refresh: async () => true };
    expect(outcomes(await attemptAll(held, { sesQuota }))).toEqual(
      Array<string>(held.length).fill("parked"),
    );

    const release = new Date(at(held.length).getTime() + 2 * 3_600_000);
    vi.setSystemTime(release);
    const released: string[] = [];
    await drainQuotaParked(db, {
      isCloud: true,
      enqueueSends: async (batch) => {
        released.push(...batch.map((job) => job.emailId).filter((id) => held.includes(id)));
      },
    });
    expect(released).toHaveLength(held.length);
    const again = await attemptAll(released);
    expect(outcomes(again)).toEqual([
      ...Array<string>(held.length - WAITING).fill("sent"),
      ...Array<string>(WAITING).fill("deferred"),
    ]);
    expect(again.flatMap((a) => a.rescheduled)).toEqual(paced(release));
  });

  it("books anew a row rescheduled past its slot, when its new time comes", async () => {
    const team = await pooledTeam("burst-moved", "u-burst-moved");
    const ids: string[] = [];
    for (let i = 0; i < 2 * FREE_BURST + WAITING; i++) {
      ids.push(await insertEmail({ ...team, to: [`r${i}@outlook.com`], scheduledAt: NOW }));
    }
    expect(outcomes(await attemptAll(ids)).filter((o) => o === "sent")).toHaveLength(FREE_BURST);
    // PATCH /emails/{id} moves the waiting rows to tomorrow; each keeps its slot from today.
    const tomorrow = new Date(NOW.getTime() + DAY_MS);
    const moved = ids.slice(FREE_BURST);
    await db
      .update(schema.emails)
      .set({ scheduledAt: tomorrow })
      .where(inArray(schema.emails.id, moved));

    vi.setSystemTime(tomorrow);
    const due = await attemptAll(moved);
    expect(outcomes(due)).toEqual([
      ...Array<string>(moved.length - WAITING).fill("sent"),
      ...Array<string>(WAITING).fill("deferred"),
    ]);
    expect(due.flatMap((a) => a.rescheduled)).toEqual(paced(tomorrow));
  });

  it("books anew the rows the Free fuse held at their slots, so its release goes out as a fresh burst", async () => {
    const team = await pooledTeam("burst-fuse", "u-burst-fuse");
    const ids: string[] = [];
    for (let i = 0; i < 2 * FREE_BURST + WAITING; i++) {
      ids.push(await insertEmail({ ...team, to: [`r${i}@outlook.com`] }));
    }
    expect(outcomes(await attemptAll(ids)).filter((o) => o === "sent")).toHaveLength(FREE_BURST);
    // The fuse trips: each waiting row reaches its slot and parks on it.
    const tripped = { freeFuseTrippedAt: NOW, freeFuseComplaints: 3 };
    await db
      .insert(schema.instanceSettings)
      .values({ id: 1, ...tripped })
      .onConflictDoUpdate({ target: schema.instanceSettings.id, set: tripped });
    const held = ids.slice(FREE_BURST);
    for (const [i, id] of held.entries()) {
      vi.setSystemTime(at(i + 1));
      expect((await attempt(id, { isCloud: true })).outcome).toBe("parked");
    }

    const release = new Date(at(held.length).getTime() + 2 * 3_600_000);
    vi.setSystemTime(release);
    expect(await releaseFreeFuse(db, release)).toEqual({ complaints: 3, emails: held.length });
    const released: string[] = [];
    await drainQuotaParked(db, {
      isCloud: true,
      enqueueSends: async (batch) => {
        released.push(...batch.map((job) => job.emailId).filter((id) => held.includes(id)));
      },
    });
    expect(released).toHaveLength(held.length);
    const again = await attemptAll(released, { isCloud: true });
    expect(outcomes(again)).toEqual([
      ...Array<string>(held.length - WAITING).fill("sent"),
      ...Array<string>(WAITING).fill("deferred"),
    ]);
    expect(again.flatMap((a) => a.rescheduled)).toEqual(paced(release));
  });
});
