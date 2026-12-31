import { randomBytes, randomUUID } from "node:crypto";
import {
  broadcastSendSpacingMs,
  decryptEmailBody,
  deriveUnsubscribeKey,
  EnvKeyring,
  formatMailDate,
  hashRecipient,
  reserveWarmup,
  utcDay,
  verifyUnsubscribeToken,
  warmupCap,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import type { EmailSendRequest } from "@millionsend/queue";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drainQuotaParked, reconcileStalledBroadcasts } from "../src/handlers/cron.js";
import {
  applyMergeFields,
  type BroadcastDeps,
  type BroadcastQuotaControls,
  finalizeBroadcast,
  injectPreheader,
  sendBroadcast,
} from "../src/handlers/send-broadcast.js";
import { type SesSender, sendEmail } from "../src/handlers/send-email.js";

let db: Db;
let close: () => Promise<void>;
let teamId: string;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));
const secretKey = deriveUnsubscribeKey(randomBytes(32));
const BASE_URL = "https://app.example.com";

/**
 * Contacts are team-global, so each test needing an isolated contact set gets
 * its own team with a verified `<label>.dev` sender domain.
 */
async function seedTeam(
  label: string,
  contacts: (Partial<typeof schema.contacts.$inferInsert> & { email: string })[],
): Promise<{ teamId: string; ids: Record<string, string> }> {
  const tId = await createTeam(db, label);
  await db
    .insert(schema.user)
    .values({ id: `${label}-owner`, name: "", email: `${label}-owner@example.com` });
  await db
    .insert(schema.teamMembers)
    .values({ teamId: tId, userId: `${label}-owner`, role: "owner" });
  await db.insert(schema.domains).values({
    teamId: tId,
    name: `${label}.dev`,
    region: "us-east-1",
    status: "verified",
    verifiedAt: new Date(),
    sesConfigurationSet: "ms-set",
  });
  const ids: Record<string, string> = {};
  if (contacts.length > 0) {
    const inserted = await db
      .insert(schema.contacts)
      .values(contacts.map((c) => ({ ...c, teamId: tId })))
      .returning({ id: schema.contacts.id, email: schema.contacts.email });
    for (const c of inserted) ids[c.email] = c.id;
  }
  return { teamId: tId, ids };
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  ({ teamId } = await seedTeam("acme", [
    { email: "a@example.com" },
    { email: "b@example.com" },
    { email: "gone@example.com", unsubscribed: true },
  ]));
});
afterAll(() => close());

/** Captures the owners' reports; every other test runs without a mailer and mails nothing. */
function captureMailer() {
  const sends: { to: string; kind: string; subject: string; text: string }[] = [];
  const mailer: NonNullable<BroadcastDeps["mailer"]> = {
    send: async (to, m) => {
      sends.push({ to, kind: m.kind, subject: m.subject, text: m.text });
    },
  };
  return { sends, mailer, appBaseUrl: BASE_URL };
}

function makeDeps(overrides: Partial<BroadcastDeps> = {}): {
  deps: BroadcastDeps;
  enqueued: string[];
  startAfters: (Date | undefined)[];
  batches: EmailSendRequest[][];
} {
  const enqueued: string[] = [];
  const startAfters: (Date | undefined)[] = [];
  const batches: EmailSendRequest[][] = [];
  return {
    enqueued,
    startAfters,
    batches,
    deps: {
      keyring,
      unsubscribeSecretKey: secretKey,
      unsubscribeBaseUrl: BASE_URL,
      isCloud: false,
      enqueueEmailSends: async (batch) => {
        batches.push([...batch]);
        for (const job of batch) {
          enqueued.push(job.emailId);
          startAfters.push(job.startAfter);
        }
      },
      // Batch of 1 exercises the keyset pagination.
      batchSize: 1,
      ...overrides,
    },
  };
}

/** The region's room ledger as the fan-out sees it, admitting up to `room` rows. */
function fakeControls(
  room: number,
  capacity = { max24h: 100_000, sentLast24h: 0, maxSendRate: 14 },
): {
  controls: BroadcastQuotaControls;
  calls: { taken: [string | undefined, string, number][]; progress: number[]; done: string[] };
} {
  const calls = {
    taken: [] as [string | undefined, string, number][],
    progress: [] as number[],
    done: [] as string[],
  };
  return {
    calls,
    controls: {
      take: (region, id, n) => {
        calls.taken.push([region, id, n]);
        return Math.min(n, room);
      },
      progress: (_id, emitted) => {
        calls.progress.push(emitted);
      },
      done: (id) => {
        calls.done.push(id);
      },
      reserve: () => 30,
      capacity: () => capacity,
      rate: () => 14,
    },
  };
}

/** Every queued row of the broadcast leaves the queue as sent (or as given). */
async function settleRows(broadcastId: string, status: "sent" | "failed" = "sent") {
  await db
    .update(schema.emails)
    .set({ latestStatus: status, sentAt: status === "sent" ? new Date() : null })
    .where(
      and(eq(schema.emails.broadcastId, broadcastId), eq(schema.emails.latestStatus, "queued")),
    );
}

async function insertBroadcast(
  overrides: Partial<typeof schema.broadcasts.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(schema.broadcasts)
    .values({
      teamId,
      from: "Acme <hi@acme.dev>",
      subject: "launch",
      html: '<p>Hi</p><a href="{{{UNSUBSCRIBE_URL}}}">bye</a>',
      text: "Hi. Unsubscribe: {{{UNSUBSCRIBE_URL}}}",
      status: "scheduled",
      scheduledAt: new Date(Date.now() - 1000),
      ...overrides,
    })
    .returning({ id: schema.broadcasts.id });
  if (!row) throw new Error("broadcast insert failed");
  return row.id;
}

const emailsOf = (broadcastId: string) =>
  db.select().from(schema.emails).where(eq(schema.emails.broadcastId, broadcastId));

it("sends from a subdomain its domain takes, and cancels one it does not", async () => {
  const { teamId: tId } = await seedTeam("subdomains", [{ email: "reader@example.com" }]);
  const run = async () => {
    const broadcastId = await insertBroadcast({
      teamId: tId,
      from: "Acme <hi@acme.subdomains.dev>",
    });
    await sendBroadcast(db, makeDeps().deps, { broadcastId });
    return broadcastId;
  };
  const statusOf = async (id: string) =>
    (await db.select().from(schema.broadcasts).where(eq(schema.broadcasts.id, id)))[0]?.status;
  expect(await statusOf(await run())).toBe("canceled");
  const [domain] = await db
    .update(schema.domains)
    .set({ receivingEnabled: true, receivingSubdomains: true })
    .where(eq(schema.domains.teamId, tId))
    .returning({ id: schema.domains.id });
  const sent = await run();
  expect(await statusOf(sent)).toBe("sending");
  expect(await emailsOf(sent)).toMatchObject([
    { from: "Acme <hi@acme.subdomains.dev>", domainId: domain?.id },
  ]);
});

it("a broadcast with no segment or topic fans out to ALL subscribed team contacts, personalizes, and marks sent once every row has gone", async () => {
  const broadcastId = await insertBroadcast();
  const mail = captureMailer();
  const { deps, enqueued } = makeDeps(mail);

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.to[0]).sort()).toEqual(["a@example.com", "b@example.com"]);
  expect(enqueued.sort()).toEqual(rows.map((r) => r.id).sort());

  // The walk is done, the rows are still queued: sending, walk marked, no report yet.
  const [walked] = await db
    .select()
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(walked?.status).toBe("sending");
  expect(walked?.recipientCount).toBe(2);
  expect(walked?.fanOutCursor).toBeNull();
  expect(mail.sends).toEqual([]);
  expect(await finalizeBroadcast(db, deps, broadcastId)).toBe(false);

  await settleRows(broadcastId);
  expect(await finalizeBroadcast(db, deps, broadcastId)).toBe(true);
  // The owners' report: what went out, to how many, with the link.
  expect(mail.sends.map((s) => [s.to, s.kind, s.subject])).toEqual([
    ["acme-owner@example.com", "broadcast.sent", "Your broadcast went out to 2 recipients"],
  ]);
  expect(mail.sends[0]?.text).toContain('"launch" was handed to 2 contacts of acme;');
  expect(mail.sends[0]?.text).not.toContain("could not be sent");
  expect(mail.sends[0]?.text).toContain(`${BASE_URL}/broadcasts/${broadcastId}`);

  const [broadcast] = await db
    .select()
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(broadcast?.status).toBe("sent");
  expect(broadcast?.sentAt).toBeInstanceOf(Date);
  // Claimed once: a second finalizer finds nothing to flip.
  expect(await finalizeBroadcast(db, deps, broadcastId)).toBe(false);
  expect(mail.sends).toHaveLength(1);

  // Per-recipient personalization: the literal token is replaced with the
  // hosted unsubscribe URL whose token verifies back to this contact.
  const first = rows[0];
  if (!first?.bodyCiphertext || !first.bodyIv || !first.bodyWrappedDek) throw new Error("no body");
  const body = await decryptEmailBody(
    {
      ciphertext: first.bodyCiphertext,
      iv: first.bodyIv,
      wrappedDek: first.bodyWrappedDek,
      keyVersion: first.bodyKeyVersion ?? 0,
    },
    keyring,
    { teamId: first.teamId, rowId: first.id },
  );
  expect(body.html).not.toContain("{{{UNSUBSCRIBE_URL}}}");
  expect(body.text).not.toContain("{{{UNSUBSCRIBE_URL}}}");
  const match = body.html?.match(new RegExp(`${BASE_URL}/unsubscribe/([^"]+)`));
  expect(match).toBeTruthy();
  expect(verifyUnsubscribeToken(match?.[1] ?? "", secretKey)).toEqual({
    contactId: first.contactId,
    topicId: null,
    emailId: first.id,
  });
});

it("substitutes the {{{RESEND_UNSUBSCRIBE_URL}}} alias in html and text", async () => {
  const { teamId: tid, ids } = await seedTeam("alias", [{ email: "al@example.com" }]);
  const broadcastId = await insertBroadcast({
    teamId: tid,
    from: "Alias <hi@alias.dev>",
    html: '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}">bye</a>',
    text: "Bye: {{{RESEND_UNSUBSCRIBE_URL}}}",
  });
  const { deps } = makeDeps();

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  const [row] = await emailsOf(broadcastId);
  if (!row?.bodyCiphertext || !row.bodyIv || !row.bodyWrappedDek) throw new Error("no body");
  const body = await decryptEmailBody(
    {
      ciphertext: row.bodyCiphertext,
      iv: row.bodyIv,
      wrappedDek: row.bodyWrappedDek,
      keyVersion: row.bodyKeyVersion ?? 0,
    },
    keyring,
    { teamId: row.teamId, rowId: row.id },
  );
  expect(body.html).not.toContain("{{{");
  expect(body.text).not.toContain("{{{");
  expect(body.text).toContain(`${BASE_URL}/unsubscribe/`);
  const match = body.html?.match(new RegExp(`${BASE_URL}/unsubscribe/([^"]+)`));
  expect(verifyUnsubscribeToken(match?.[1] ?? "", secretKey)).toEqual({
    contactId: ids["al@example.com"],
    topicId: null,
    emailId: expect.any(String),
  });
});

it("suppressed recipients are skipped like unsubscribed ones", async () => {
  const [extra] = await db
    .insert(schema.contacts)
    .values({ teamId, email: "bounced@example.com" })
    .returning({ id: schema.contacts.id });
  if (!extra) throw new Error("contact insert failed");
  await db.insert(schema.suppressions).values({
    teamId,
    emailHash: hashRecipient("bounced@example.com"),
    email: "bounced@example.com",
    reason: "hard_bounce",
  });
  const broadcastId = await insertBroadcast();

  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");

  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.to[0]).sort()).toEqual(["a@example.com", "b@example.com"]);

  await db.delete(schema.suppressions).where(eq(schema.suppressions.teamId, teamId));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, extra.id));
});

it("re-running a fan-out never double-sends: no duplicate rows, jobs or reports", async () => {
  const broadcastId = await insertBroadcast();
  const mail = captureMailer();
  const first = makeDeps(mail);
  expect(await sendBroadcast(db, first.deps, { broadcastId })).toBe("sent");
  expect(first.enqueued).toHaveLength(2);

  // A re-run after a crash mid-fan-out walks again and finds every row there.
  const second = makeDeps(mail);
  expect(await sendBroadcast(db, second.deps, { broadcastId })).toBe("sent");
  expect(await emailsOf(broadcastId)).toHaveLength(2);
  // Conflicted rows enqueue nothing — their jobs already exist.
  expect(second.enqueued).toHaveLength(0);

  await settleRows(broadcastId);
  expect(await finalizeBroadcast(db, first.deps, broadcastId)).toBe(true);
  // A completed broadcast is a no-op.
  const third = makeDeps(mail);
  expect(await sendBroadcast(db, third.deps, { broadcastId })).toBe("skipped");
  expect(mail.sends.map((s) => s.kind)).toEqual(["broadcast.sent"]);
});

it("a resumed walk starts from the committed cursor: nothing skipped, nothing sent twice", async () => {
  const { teamId: tId, ids } = await seedTeam("cursor", [
    { email: "c1@example.com" },
    { email: "c2@example.com" },
    { email: "c3@example.com" },
    { email: "c4@example.com" },
    { email: "c5@example.com" },
  ]);
  const broadcastId = await insertBroadcast({ teamId: tId, from: "Acme <hi@cursor.dev>" });
  const controller = new AbortController();
  const first = makeDeps({ batchSize: 2, signal: controller.signal });
  // The walk stops at the top of page 3, after page 2's heartbeat persisted
  // page 1's last id: the last page whose rows and jobs are all committed.
  const enqueue = first.deps.enqueueEmailSends;
  first.deps.enqueueEmailSends = async (batch) => {
    await enqueue(batch);
    if (first.enqueued.length === 4) controller.abort();
  };
  await expect(sendBroadcast(db, first.deps, { broadcastId })).rejects.toThrow(/fan-out aborted/);
  const contactIds = Object.values(ids).sort();
  const [interrupted] = await db
    .select({ cursor: schema.broadcasts.fanOutCursor, status: schema.broadcasts.status })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(interrupted).toEqual({ cursor: contactIds[1], status: "sending" });

  const second = makeDeps({ batchSize: 2 });
  expect(await sendBroadcast(db, second.deps, { broadcastId })).toBe("sent");
  // Page 2 conflicts row by row; page 3 is new. Every contact exactly once.
  expect(second.enqueued).toHaveLength(1);
  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.contactId).sort()).toEqual(contactIds);
  expect(new Set([...first.enqueued, ...second.enqueued]).size).toBe(5);
  const [resumed] = await db
    .select({ cursor: schema.broadcasts.fanOutCursor, count: schema.broadcasts.recipientCount })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(resumed).toEqual({ cursor: null, count: 5 });
});

it("admits up to the region's room and parks the rest with no reservation and no job", async () => {
  const { teamId: tId } = await seedTeam("room", [
    { email: "r1@example.com" },
    { email: "r2@example.com" },
    { email: "r3@example.com" },
    { email: "r4@example.com" },
    { email: "r5@example.com" },
  ]);
  const broadcastId = await insertBroadcast({ teamId: tId, from: "Acme <hi@room.dev>" });
  const { controls, calls } = fakeControls(3);
  const { deps, enqueued } = makeDeps({ isCloud: true, sesQuota: controls, batchSize: 2 });
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  const rows = await emailsOf(broadcastId);
  const queued = rows.filter((r) => r.latestStatus === "queued");
  const parked = rows.filter((r) => r.latestStatus === "queued_quota");
  expect(queued).toHaveLength(3);
  expect(parked).toHaveLength(2);
  expect(parked.every((r) => r.scheduledAt === null)).toBe(true);
  expect(enqueued.sort()).toEqual(queued.map((r) => r.id).sort());
  // The walk asked for the whole audience once, reported its progress per
  // page and closed its grant; only the admitted rows charged the plan.
  expect(calls.taken).toEqual([["us-east-1", broadcastId, 5]]);
  expect(calls.progress.at(-1)).toBe(3);
  expect(calls.done).toEqual([broadcastId]);
  const [counter] = await db
    .select({ accepted: schema.usageCounters.accepted })
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.teamId, tId));
  expect(counter?.accepted).toBe(3);
  const [row] = await db
    .select({ status: schema.broadcasts.status, count: schema.broadcasts.recipientCount })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(row).toEqual({ status: "sending", count: 5 });
});

it("a paced broadcast tells the owners once at walk end, then reports when the last row has gone", async () => {
  const { teamId: tId } = await seedTeam("paced", [
    { email: "p1@example.com" },
    { email: "p2@example.com" },
    { email: "p3@example.com" },
  ]);
  // A region of its own: the estimate is shared with every broadcast still
  // sending in the region, and other tests leave some behind.
  await db
    .update(schema.domains)
    .set({ region: "eu-west-1" })
    .where(eq(schema.domains.teamId, tId));
  const broadcastId = await insertBroadcast({ teamId: tId, from: "Acme <hi@paced.dev>" });
  const mail = captureMailer();
  // A two-row quota: one row a day, so the two parked rows take days.
  const { controls } = fakeControls(1, { max24h: 2, sentLast24h: 0, maxSendRate: 14 });
  const { deps } = makeDeps({ sesQuota: controls, ...mail });
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  expect(mail.sends.map((s) => [s.kind, s.subject])).toEqual([
    ["broadcast.sending", "Your broadcast is going out over 3 days"],
  ]);
  expect(mail.sends[0]?.text).toContain("1 of 3 emails went out in the first wave");
  expect(mail.sends[0]?.text).toMatch(/the last goes out about .* UTC\./);
  expect(mail.sends[0]?.text).toContain(
    "paced's transactional email doesn't wait behind this broadcast.",
  );
  expect(mail.sends[0]?.text).toContain(`${BASE_URL}/broadcasts/${broadcastId}`);
  // Nothing more while rows wait; the walk-end note is said once.
  expect(await finalizeBroadcast(db, deps, broadcastId)).toBe(false);
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  expect(mail.sends).toHaveLength(1);

  // The drain released and the lanes sent everything; one row failed.
  await db
    .update(schema.emails)
    .set({ latestStatus: "queued" })
    .where(
      and(
        eq(schema.emails.broadcastId, broadcastId),
        eq(schema.emails.latestStatus, "queued_quota"),
      ),
    );
  const [loser] = await emailsOf(broadcastId);
  await db
    .update(schema.emails)
    .set({ latestStatus: "failed" })
    .where(eq(schema.emails.id, loser?.id ?? ""));
  await settleRows(broadcastId);
  expect(await finalizeBroadcast(db, deps, broadcastId)).toBe(true);
  expect(mail.sends.map((s) => s.kind)).toEqual(["broadcast.sending", "broadcast.sent"]);
  expect(mail.sends[1]?.subject).toBe("Your broadcast went out to 3 recipients");
  expect(mail.sends[1]?.text).toContain("1 could not be sent.");
  const [row] = await db
    .select({ status: schema.broadcasts.status, sentAt: schema.broadcasts.sentAt })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(row?.status).toBe("sent");
  expect(row?.sentAt).toBeInstanceOf(Date);
});

it("broadcast emails carry RFC 8058 headers through the SES send", async () => {
  const broadcastId = await insertBroadcast();
  const { deps } = makeDeps();
  await sendBroadcast(db, deps, { broadcastId });
  const [email] = await emailsOf(broadcastId);
  if (!email) throw new Error("no email row");

  const sends: Buffer[] = [];
  const ses: SesSender = {
    async sendRaw({ raw }) {
      sends.push(raw);
      return { messageId: `mid-${sends.length}` };
    },
  };
  const outcome = await sendEmail(
    db,
    { keyring, ses, unsubscribe: { secretKey, baseUrl: BASE_URL } },
    { emailId: email.id },
  );
  expect(outcome).toBe("sent");
  // Unfold wrapped headers before matching; casing is normalized by nodemailer.
  const mime = (sends[0]?.toString("utf8") ?? "").replace(/\r?\n[ \t]+/g, " ").toLowerCase();
  expect(mime).toContain(`list-unsubscribe: <${BASE_URL}/unsubscribe/`.toLowerCase());
  expect(mime).toContain("list-unsubscribe-post: list-unsubscribe=one-click");
});

it("a broadcast email refuses to send when unsubscribe is not configured", async () => {
  const broadcastId = await insertBroadcast();
  const { deps } = makeDeps();
  await sendBroadcast(db, deps, { broadcastId });
  const rows = await emailsOf(broadcastId);
  const pending = rows.find((r) => r.latestStatus === "queued");
  if (!pending) throw new Error("no queued email row");

  const ses: SesSender = {
    async sendRaw() {
      throw new Error("must not reach SES");
    },
  };
  await expect(sendEmail(db, { keyring, ses }, { emailId: pending.id })).rejects.toThrow(
    /unsubscribe is not configured/,
  );
});

it("cancel before fan-out sends nothing", async () => {
  const broadcastId = await insertBroadcast({ status: "canceled" });
  const { deps, enqueued } = makeDeps();
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("skipped");
  expect(await emailsOf(broadcastId)).toHaveLength(0);
  expect(enqueued).toHaveLength(0);
});

/**
 * Wraps db so the given hook runs (and commits) just before the FIRST
 * db.update(...) executes — deterministically reproducing a write landing in
 * the gap between sendBroadcast's status read and its sending-claim CAS.
 */
function interposeBeforeFirstUpdate(realDb: Db, hook: () => Promise<void>): Db {
  type AnyFn = (...args: unknown[]) => unknown;
  let armed = true;
  const wrapChain = (target: object): object =>
    new Proxy(target, {
      get(t, prop) {
        const value = (t as Record<PropertyKey, unknown>)[prop];
        if (prop === "then" && typeof value === "function") {
          return (onOk: AnyFn, onErr: AnyFn) =>
            hook().then(() => (value as AnyFn).call(t, onOk, onErr), onErr);
        }
        if (typeof value === "function") {
          return (...args: unknown[]) => wrapChain((value as AnyFn).apply(t, args) as object);
        }
        return value;
      },
    });
  return new Proxy(realDb as object, {
    get(t, prop) {
      const value = (t as Record<PropertyKey, unknown>)[prop];
      if (prop === "update" && armed) {
        return (...args: unknown[]) => {
          armed = false;
          return wrapChain((value as AnyFn).apply(t, args) as object);
        };
      }
      return typeof value === "function" ? (value as AnyFn).bind(t) : value;
    },
  }) as Db;
}

it("a stop landing mid-walk closes the grant and cancels the rows the last page wrote", async () => {
  const { teamId: tId } = await seedTeam("stop", [
    { email: "s1@example.com" },
    { email: "s2@example.com" },
    { email: "s3@example.com" },
    { email: "s4@example.com" },
  ]);
  const broadcastId = await insertBroadcast({ teamId: tId, from: "Acme <hi@stop.dev>" });
  const { controls, calls } = fakeControls(100);
  const d = makeDeps({ sesQuota: controls, batchSize: 2 });
  const enqueue = d.deps.enqueueEmailSends;
  // The owner stops the rest right after page 1 committed; page 2's
  // heartbeat loses its CAS.
  d.deps.enqueueEmailSends = async (batch) => {
    await enqueue(batch);
    if (d.enqueued.length === 2) {
      await db
        .update(schema.broadcasts)
        .set({ status: "canceled" })
        .where(eq(schema.broadcasts.id, broadcastId));
    }
  };
  expect(await sendBroadcast(db, d.deps, { broadcastId })).toBe("skipped");
  expect(calls.done).toEqual([broadcastId]);
  const rows = await emailsOf(broadcastId);
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.latestStatus === "canceled")).toBe(true);
});

it("a cancel racing the sending claim fans out nothing", async () => {
  const broadcastId = await insertBroadcast();
  const { deps, enqueued } = makeDeps();
  // The cancel lands after sendBroadcast's status SELECT but before its
  // claim UPDATE — the claim must lose and the fan-out must not run.
  const racingDb = interposeBeforeFirstUpdate(db, async () => {
    await db
      .update(schema.broadcasts)
      .set({ status: "canceled", updatedAt: new Date() })
      .where(eq(schema.broadcasts.id, broadcastId));
  });

  expect(await sendBroadcast(racingDb, deps, { broadcastId })).toBe("skipped");
  expect(await emailsOf(broadcastId)).toHaveLength(0);
  expect(enqueued).toHaveLength(0);
  const [broadcast] = await db
    .select()
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(broadcast?.status).toBe("canceled");
});

it("cloud fan-out reserves daily quota and parks the overflow as queued_quota", async () => {
  const { teamId: qTeamId } = await seedTeam("quota", [
    { email: "q1@example.com" },
    { email: "q2@example.com" },
    { email: "q3@example.com" },
  ]);
  // Free plan cap is 100/day plus 50% tolerance (150); 148 already accepted
  // → headroom for 2 of 3.
  await db.insert(schema.usageCounters).values({ teamId: qTeamId, day: utcDay(), accepted: 148 });
  const broadcastId = await insertBroadcast({
    teamId: qTeamId,
    from: "Acme <hi@quota.dev>",
  });
  const mail = captureMailer();
  const { deps, enqueued } = makeDeps({ isCloud: true, ...mail });

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  // Anything parked turns the report into the quota notice.
  expect(mail.sends.map((s) => [s.to, s.subject])).toEqual([
    ["quota-owner@example.com", "1 of 3 broadcast recipients are waiting for the quota"],
  ]);
  expect(mail.sends[0]?.text).toContain(
    "2 emails went out; 1 are parked because quota reached its quota of 100.",
  );
  expect(mail.sends[0]?.text).toContain("after the reset at 00:00 UTC");
  expect(mail.sends[0]?.text).toContain(`${BASE_URL}/settings/billing`);

  const rows = await emailsOf(broadcastId);
  expect(rows).toHaveLength(3);
  const queued = rows.filter((r) => r.latestStatus === "queued");
  const parked = rows.filter((r) => r.latestStatus === "queued_quota");
  expect(queued).toHaveLength(2);
  expect(parked).toHaveLength(1);
  // Only accepted rows get an email.send job; parked ones wait for the
  // daily quota drain.
  expect(enqueued.sort()).toEqual(queued.map((r) => r.id).sort());
  const [counter] = await db
    .select()
    .from(schema.usageCounters)
    .where(eq(schema.usageCounters.teamId, qTeamId));
  expect(counter?.accepted).toBe(150);
});

it("cloud fan-out on a monthly plan parks at the included volume and names the renewal date", async () => {
  const { teamId: mTeamId } = await seedTeam("monthly", [
    { email: "m1@example.com" },
    { email: "m2@example.com" },
    { email: "m3@example.com" },
  ]);
  const periodStart = new Date(Date.now() - 10 * 86_400_000);
  const periodEnd = new Date(Date.now() + 20 * 86_400_000);
  await db
    .update(schema.teams)
    .set({
      plan: "pro",
      planQuota: 100_000,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      overageEnabled: false,
    })
    .where(eq(schema.teams.id, mTeamId));
  // No tolerance on a monthly plan: one slot left means one of three goes.
  await db.insert(schema.usagePeriods).values({ teamId: mTeamId, periodStart, accepted: 99_999 });
  const broadcastId = await insertBroadcast({ teamId: mTeamId, from: "Acme <hi@monthly.dev>" });
  const mail = captureMailer();
  const { deps, enqueued } = makeDeps({ isCloud: true, ...mail });

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  expect(mail.sends.map((s) => s.subject)).toEqual([
    "2 of 3 broadcast recipients are waiting for the quota",
  ]);
  expect(mail.sends[0]?.text).toContain(
    "1 emails went out; 2 are parked because monthly reached its quota of 100,000.",
  );
  expect(mail.sends[0]?.text).toContain(
    `They go out when the period renews on ${formatMailDate("en", periodEnd)}, as soon as overage is turned on in Billing`,
  );
  const rows = await emailsOf(broadcastId);
  expect(rows.filter((r) => r.latestStatus === "queued")).toHaveLength(1);
  expect(rows.filter((r) => r.latestStatus === "queued_quota")).toHaveLength(2);
  expect(enqueued).toHaveLength(1);
  const [period] = await db
    .select({ accepted: schema.usagePeriods.accepted })
    .from(schema.usagePeriods)
    .where(eq(schema.usagePeriods.teamId, mTeamId));
  expect(period?.accepted).toBe(100_000);
});

it("cloud fan-out re-reads the billing period per page, so a renewal mid-walk counts the rest against the new period", async () => {
  const { teamId: rTeamId } = await seedTeam("renew", [
    { email: "r1@example.com" },
    { email: "r2@example.com" },
  ]);
  const start = new Date(Date.now() - 10 * 86_400_000);
  const end = new Date(Date.now() + 20 * 86_400_000);
  const nextEnd = new Date(Date.now() + 50 * 86_400_000);
  await db
    .update(schema.teams)
    .set({ plan: "pro", planQuota: 100_000, currentPeriodStart: start, currentPeriodEnd: end })
    .where(eq(schema.teams.id, rTeamId));
  const broadcastId = await insertBroadcast({ teamId: rTeamId, from: "Acme <hi@renew.dev>" });
  const { deps } = makeDeps({ isCloud: true });
  // The renewal webhook lands between the two one-contact pages.
  const enqueue = deps.enqueueEmailSends;
  deps.enqueueEmailSends = async (batch) => {
    await enqueue(batch);
    await db
      .update(schema.teams)
      .set({ currentPeriodStart: end, currentPeriodEnd: nextEnd })
      .where(eq(schema.teams.id, rTeamId));
  };

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  expect(
    await db
      .select({
        periodStart: schema.usagePeriods.periodStart,
        accepted: schema.usagePeriods.accepted,
      })
      .from(schema.usagePeriods)
      .where(eq(schema.usagePeriods.teamId, rTeamId))
      .orderBy(schema.usagePeriods.periodStart),
  ).toEqual([
    { periodStart: start, accepted: 1 },
    { periodStart: end, accepted: 1 },
  ]);
});

async function seedThrottleTeam(
  label: string,
  counter: Partial<typeof schema.usageCounters.$inferInsert>,
): Promise<{ broadcastId: string; teamId: string }> {
  const { teamId: tId } = await seedTeam(label, [
    { email: "t1@example.com" },
    { email: "t2@example.com" },
    { email: "t3@example.com" },
  ]);
  await db.insert(schema.usageCounters).values({ teamId: tId, day: utcDay(), ...counter });
  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: `Acme <hi@${label}.dev>`,
  });
  return { broadcastId, teamId: tId };
}

it("throttles the fan-out drip when the team is over the risk line, one enqueue per page", async () => {
  // 90/2000 = 4.5% hard bounces: over WARN (4%), under PAUSE (5%), volume >= floor.
  const { broadcastId } = await seedThrottleTeam("bc-throttle", {
    sent: 2000,
    bounced: 90,
    hardBounced: 90,
  });
  const { deps, startAfters, batches } = makeDeps({ batchSize: 2 });

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");

  // Three contacts over pages of two: one statement per page, the drip
  // running on across the page boundary.
  expect(batches.map((b) => b.length)).toEqual([2, 1]);
  expect(startAfters).toHaveLength(3);
  expect(startAfters.every((d) => d instanceof Date)).toBe(true);
  const [t0, t1, t2] = startAfters.map((d) => (d as Date).getTime());
  if (t0 === undefined || t1 === undefined || t2 === undefined)
    throw new Error("missing startAfter");
  const spacing = broadcastSendSpacingMs("warning");
  // Deltas between consecutive enqueues equal the core spacing exactly; the
  // absolute base (wall clock) is never asserted.
  expect(t1 - t0).toBe(spacing);
  expect(t2 - t1).toBe(spacing);
  // The drip is persisted on each row, so the send handler defers to it and
  // the reconcile sweep leaves not-yet-due rows alone.
  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.scheduledAt?.getTime()).sort()).toEqual([t0, t1, t2].sort());
});

it("fans out at full rate (no startAfter) when the team is ok", async () => {
  // 10/2000 = 0.5% bounce: clean, over the volume floor → ok, full rate.
  const { broadcastId } = await seedThrottleTeam("bc-fullrate", {
    sent: 2000,
    bounced: 10,
  });
  const { deps, startAfters } = makeDeps();

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");

  expect(startAfters).toHaveLength(3);
  expect(startAfters.every((d) => d === undefined)).toBe(true);
  expect((await emailsOf(broadcastId)).every((r) => r.scheduledAt === null)).toBe(true);
});

it("a team crossing the pause line mid-walk drips the rest of the fan-out from the next page", async () => {
  // 10/2000 = 0.5% hard bounces: ok when the walk starts.
  const { broadcastId, teamId: tId } = await seedThrottleTeam("bc-midwalk", {
    sent: 2000,
    bounced: 10,
    hardBounced: 10,
  });
  const { deps, startAfters } = makeDeps();
  // The first page's bounces land before the next page: 210/2000 = 10.5%
  // in the pause window.
  const enqueue = deps.enqueueEmailSends;
  deps.enqueueEmailSends = async (batch) => {
    await enqueue(batch);
    await db
      .update(schema.usageCounters)
      .set({ bounced: 210, hardBounced: 210 })
      .where(eq(schema.usageCounters.teamId, tId));
  };

  const walkStart = Date.now();
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");

  expect(startAfters).toHaveLength(3);
  const [first, t1, t2] = startAfters.map((d) => d?.getTime());
  expect(first).toBeUndefined();
  if (t1 === undefined || t2 === undefined) throw new Error("no drip after the pause line");
  // A slot already in the past is no drip: the job and the row are due at once.
  expect(t1).toBeGreaterThanOrEqual(walkStart);
  expect(t2 - t1).toBe(broadcastSendSpacingMs("paused"));
  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.scheduledAt?.getTime()).sort()).toEqual([t1, t2, undefined]);
});

it("rows a fan-out queued before its team crossed the pause line wait for the drain and send once the rates recover", async () => {
  // 10/2000 = 0.5% hard bounces: ok for the whole walk, so no row carries a drip.
  const { broadcastId, teamId: tId } = await seedThrottleTeam("bc-crossed", {
    sent: 2000,
    bounced: 10,
    hardBounced: 10,
  });
  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");
  const ids = (await emailsOf(broadcastId)).map((r) => r.id);
  expect(ids).toHaveLength(3);
  const bounces = (n: number) =>
    db
      .update(schema.usageCounters)
      .set({ bounced: n, hardBounced: n })
      .where(eq(schema.usageCounters.teamId, tId));
  // 210/2000 = 10.5% in the pause window.
  await bounces(210);

  const sends: Buffer[] = [];
  const ses: SesSender = {
    async sendRaw({ raw }) {
      sends.push(raw);
      return { messageId: `crossed-${sends.length}` };
    },
  };
  const sendDeps = { keyring, ses, unsubscribe: { secretKey, baseUrl: BASE_URL } };
  for (const emailId of ids) expect(await sendEmail(db, sendDeps, { emailId })).toBe("parked");
  expect(sends).toHaveLength(0);

  const released: string[] = [];
  const drainDeps = {
    isCloud: false,
    enqueueSends: async (batch: readonly { emailId: string }[]) => {
      released.push(...batch.map((j) => j.emailId));
    },
  };
  await drainQuotaParked(db, drainDeps);
  expect(released.filter((id) => ids.includes(id))).toEqual([]);
  expect((await emailsOf(broadcastId)).every((r) => r.latestStatus === "queued_quota")).toBe(true);

  await bounces(10);
  await drainQuotaParked(db, drainDeps);
  expect(released.filter((id) => ids.includes(id)).sort()).toEqual([...ids].sort());
  for (const emailId of ids) expect(await sendEmail(db, sendDeps, { emailId })).toBe("sent");
  expect(sends).toHaveLength(3);
});

it("an aborted signal fails the walk at the next page so the job retries; the resumed walk skips fanned-out contacts and keeps its drip tight", async () => {
  const { broadcastId } = await seedThrottleTeam("bc-resume", {
    sent: 2000,
    bounced: 90,
    hardBounced: 90,
  });
  const ac = new AbortController();
  const first = makeDeps({ signal: ac.signal });
  // The signal flips inside the first page's enqueue, like a shutdown
  // landing mid-walk: that page completes, the next one is never read.
  const firstEnqueue = first.deps.enqueueEmailSends;
  first.deps.enqueueEmailSends = async (batch) => {
    await firstEnqueue(batch);
    ac.abort();
  };
  await expect(sendBroadcast(db, first.deps, { broadcastId })).rejects.toThrow(/fan-out aborted/);
  expect(first.enqueued).toHaveLength(1);
  const [row] = await db
    .select({ status: schema.broadcasts.status })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(row?.status).toBe("sending");

  const second = makeDeps();
  expect(await sendBroadcast(db, second.deps, { broadcastId })).toBe("sent");
  expect(await emailsOf(broadcastId)).toHaveLength(3);
  // The conflicted contact enqueues nothing and leaves no gap in the drip:
  // the two new rows sit one spacing apart from the resumed walk's base.
  expect(second.enqueued).not.toContain(first.enqueued[0]);
  expect(second.batches.every((b) => b.length === 1)).toBe(true);
  const [t0, t1] = second.startAfters.map((d) => (d as Date).getTime());
  if (t0 === undefined || t1 === undefined) throw new Error("missing startAfter");
  expect(t1 - t0).toBe(broadcastSendSpacingMs("warning"));
});

it("defers a not-yet-due scheduled broadcast back to the queue", async () => {
  const due = new Date(Date.now() + 60 * 60 * 1000);
  const broadcastId = await insertBroadcast({ scheduledAt: due });
  const rescheduled: { id: string; at: Date }[] = [];
  const { deps } = makeDeps({
    reschedule: async (id, at) => {
      rescheduled.push({ id, at });
    },
  });
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("deferred");
  expect(rescheduled).toEqual([{ id: broadcastId, at: due }]);
  expect(await emailsOf(broadcastId)).toHaveLength(0);
});

const statusOf = async (broadcastId: string) =>
  (
    await db
      .select({ status: schema.broadcasts.status })
      .from(schema.broadcasts)
      .where(eq(schema.broadcasts.id, broadcastId))
  )[0]?.status;

it("a stored multi-mailbox from cancels the broadcast, sending nothing", async () => {
  // Legacy rows predate strict from validation: the last angle-addr's domain
  // (acme.dev) is verified, but the value is ambiguous — a lenient extractor
  // would verify one address while another could be emitted.
  const broadcastId = await insertBroadcast({
    from: "Acme <evil@other.test> <hi@acme.dev>",
  });
  const { deps, enqueued } = makeDeps();
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("canceled");
  expect(await statusOf(broadcastId)).toBe("canceled");
  expect(await emailsOf(broadcastId)).toHaveLength(0);
  expect(enqueued).toHaveLength(0);
});

it("a deleted sender domain cancels the broadcast and the rows a previous walk wrote", async () => {
  const { teamId: tId } = await seedTeam("lostdomain", [{ email: "x@example.com" }]);
  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Lost <hi@lostdomain.dev>",
    status: "sending",
  });
  const [d] = await db
    .select({ id: schema.domains.id })
    .from(schema.domains)
    .where(eq(schema.domains.teamId, tId));
  if (!d) throw new Error("domain missing");
  await db.insert(schema.emails).values({
    teamId: tId,
    domainId: d.id,
    broadcastId,
    from: "Lost <hi@lostdomain.dev>",
    to: ["x@example.com"],
    subject: "launch",
    latestStatus: "queued_quota",
  });
  await db.delete(schema.domains).where(eq(schema.domains.id, d.id));
  const { deps, enqueued } = makeDeps();
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("canceled");
  expect(await statusOf(broadcastId)).toBe("canceled");
  expect((await emailsOf(broadcastId)).map((r) => r.latestStatus)).toEqual(["canceled"]);
  expect(enqueued).toHaveLength(0);
});

describe("a sender domain that is temporarily unverified", () => {
  async function seedUnverified(label: string, scheduledAgoMs: number) {
    const { teamId: tId } = await seedTeam(label, [{ email: "x@example.com" }]);
    await db
      .update(schema.domains)
      .set({ status: "temporary_failure" })
      .where(eq(schema.domains.teamId, tId));
    return insertBroadcast({
      teamId: tId,
      from: `Tmp <hi@${label}.dev>`,
      scheduledAt: new Date(Date.now() - scheduledAgoMs),
    });
  }

  it("reschedules a recent broadcast to wait for the next check", async () => {
    const broadcastId = await seedUnverified("tmpfail", 60_000);
    const rescheduled: Date[] = [];
    const { deps, enqueued } = makeDeps({
      reschedule: async (_id, at) => {
        rescheduled.push(at);
      },
    });
    const before = Date.now();
    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("deferred");
    expect(rescheduled).toHaveLength(1);
    expect(rescheduled[0]?.getTime()).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
    expect(await statusOf(broadcastId)).toBe("scheduled");
    expect(enqueued).toHaveLength(0);
  });

  it("keeps waiting however long it was held, and cancels once the domain failed", async () => {
    const broadcastId = await seedUnverified("tmpstale", 3 * 24 * 60 * 60 * 1000);
    const rescheduled: Date[] = [];
    const { deps, enqueued } = makeDeps({
      reschedule: async (_id, at) => {
        rescheduled.push(at);
      },
    });
    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("deferred");
    expect(await statusOf(broadcastId)).toBe("scheduled");
    const [row] = await db
      .select({ teamId: schema.broadcasts.teamId })
      .from(schema.broadcasts)
      .where(eq(schema.broadcasts.id, broadcastId));
    await db
      .update(schema.domains)
      .set({ status: "failed" })
      .where(eq(schema.domains.teamId, row?.teamId ?? ""));
    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("canceled");
    expect(rescheduled).toHaveLength(1);
    expect(await statusOf(broadcastId)).toBe("canceled");
    expect(enqueued).toHaveLength(0);
  });
});

it("missing APP_BASE_URL fails the fan-out loudly, sending nothing", async () => {
  const broadcastId = await insertBroadcast();
  const { deps, enqueued } = makeDeps({ unsubscribeBaseUrl: undefined });
  await expect(sendBroadcast(db, deps, { broadcastId })).rejects.toThrow(/APP_BASE_URL/);
  expect(await emailsOf(broadcastId)).toHaveLength(0);
  expect(enqueued).toHaveLength(0);
  // Still scheduled: the job retry / reconcile sweep keeps it alive.
  const [broadcast] = await db
    .select()
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(broadcast?.status).toBe("scheduled");
});

it("injectPreheader hides escaped preview text at the top of the body", () => {
  const doc = injectPreheader('<html><body class="x"><p>Hi</p></body></html>', "New <deals> &co");
  // Inserted right after the body tag, escaped, padded with zero-width chars.
  expect(doc.startsWith('<html><body class="x"><div style="display:none')).toBe(true);
  expect(doc).toContain("New &lt;deals&gt; &amp;co");
  expect(doc).toContain("&nbsp;&zwnj;");
  expect(doc.indexOf("New &lt;deals&gt;")).toBeLessThan(doc.indexOf("<p>Hi</p>"));
  // Fragment without a <body> tag: prepended.
  expect(injectPreheader("<p>Hi</p>", "peek").startsWith('<div style="display:none')).toBe(true);
  // A `<body` run with no `>` at all: prepended, and in linear time.
  const started = performance.now();
  expect(
    injectPreheader("<body".repeat(200_000), "peek").startsWith('<div style="display:none'),
  ).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

it("fan-out injects the preheader into html only when preview_text is set", async () => {
  const { teamId: tId } = await seedTeam("preheader", [{ email: "ph@example.com" }]);
  const withPreview = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@preheader.dev>",
    previewText: "Sneak peek",
  });
  const without = await insertBroadcast({ teamId: tId, from: "Acme <hi@preheader.dev>" });

  const decrypt = async (broadcastId: string) => {
    expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");
    const [row] = await emailsOf(broadcastId);
    if (!row?.bodyCiphertext || !row.bodyIv || !row.bodyWrappedDek) throw new Error("no body");
    return decryptEmailBody(
      {
        ciphertext: row.bodyCiphertext,
        iv: row.bodyIv,
        wrappedDek: row.bodyWrappedDek,
        keyVersion: row.bodyKeyVersion ?? 0,
      },
      keyring,
      { teamId: row.teamId, rowId: row.id },
    );
  };

  const body = await decrypt(withPreview);
  expect(body.html?.startsWith('<div style="display:none')).toBe(true);
  expect(body.html).toContain("Sneak peek");
  // The hidden div precedes the original content; text bodies stay untouched.
  expect(body.html?.indexOf("Sneak peek")).toBeLessThan(body.html?.indexOf("<p>Hi</p>") ?? -1);
  expect(body.text).not.toContain("Sneak peek");

  const plain = await decrypt(without);
  expect(plain.html).not.toContain("display:none");
});

it("applyMergeFields substitutes contact fields, with fallbacks for null and empty", () => {
  const contact = { email: "ada@example.com", firstName: "Ada", lastName: null, properties: {} };
  expect(
    applyMergeFields("Hi {{{FIRST_NAME|there}}} {{{LAST_NAME|friend}}} ({{{EMAIL}}})", contact, {
      html: false,
    }),
  ).toBe("Hi Ada friend (ada@example.com)");
  // Empty string counts as absent, same as null.
  expect(
    applyMergeFields("{{{FIRST_NAME|there}}}", { ...contact, firstName: "" }, { html: false }),
  ).toBe("there");
  // Absent field without a fallback yields "" — the raw token never ships.
  expect(applyMergeFields("Hi {{{LAST_NAME}}}.", contact, { html: false })).toBe("Hi .");
});

it("applyMergeFields resolves custom properties, with fallback and no leaked token", () => {
  const contact = {
    email: "ada@example.com",
    firstName: "Ada",
    lastName: null,
    properties: { plan: "free", tier: "" },
  };
  expect(applyMergeFields("Plan: {{{plan|paid}}}", contact, { html: false })).toBe("Plan: free");
  // Empty property value falls back like null.
  expect(applyMergeFields("{{{tier|basic}}}", contact, { html: false })).toBe("basic");
  // Unknown property without a fallback → "" (never the raw token).
  expect(applyMergeFields("[{{{unknown}}}]", contact, { html: false })).toBe("[]");
});

it("applyMergeFields treats a token named after an Object.prototype member as unknown", () => {
  // contact.properties is a plain object: "constructor" and "toString" exist
  // on its prototype as functions, and escapeHtml throws on one, which stops
  // the fan-out at the first contact on every retry.
  const contact = { email: "ada@example.com", firstName: "Ada", lastName: null, properties: {} };
  expect(applyMergeFields("[{{{constructor}}}]", contact, { html: true })).toBe("[]");
  expect(applyMergeFields("[{{{toString|x}}}]", contact, { html: false })).toBe("[x]");
  expect(
    applyMergeFields(
      "{{{constructor}}}",
      { ...contact, properties: { constructor: "Acme" } },
      { html: true },
    ),
  ).toBe("Acme");
});

it("applyMergeFields prefers a builtin over a same-named property", () => {
  const contact = {
    email: "ada@example.com",
    firstName: "Ada",
    lastName: null,
    properties: { FIRST_NAME: "Overridden" },
  };
  expect(applyMergeFields("{{{FIRST_NAME}}}", contact, { html: false })).toBe("Ada");
});

it("applyMergeFields html-escapes a hostile property value in html bodies only", () => {
  const contact = {
    email: "ada@example.com",
    firstName: "Ada",
    lastName: null,
    properties: { plan: "<img src=x onerror=alert(1)>\"&'" },
  };
  expect(applyMergeFields("<p>{{{plan}}}</p>", contact, { html: true })).toBe(
    "<p>&lt;img src=x onerror=alert(1)&gt;&quot;&amp;&#39;</p>",
  );
  expect(applyMergeFields("{{{plan}}}", contact, { html: false })).toBe(contact.properties.plan);
});

it("applyMergeFields html-escapes contact values in html bodies only", () => {
  const contact = {
    email: "ada@example.com",
    firstName: "<img src=x onerror=alert(1)>\"&'",
    lastName: null,
    properties: {},
  };
  expect(applyMergeFields("<p>{{{FIRST_NAME}}}</p>", contact, { html: true })).toBe(
    "<p>&lt;img src=x onerror=alert(1)&gt;&quot;&amp;&#39;</p>",
  );
  expect(applyMergeFields("{{{FIRST_NAME}}}", contact, { html: false })).toBe(contact.firstName);
});

it("fan-out personalizes merge fields per contact in html and text", async () => {
  const { teamId: mergeTeamId } = await seedTeam("merge", [
    {
      email: "hostile@example.com",
      firstName: "<b>Ada</b>",
      lastName: null,
      properties: { plan: "<b>pro</b>" },
    },
  ]);
  const broadcastId = await insertBroadcast({
    teamId: mergeTeamId,
    from: "Acme <hi@merge.dev>",
    subject: "{{{FIRST_NAME|there}}}, your {{{plan}}} plan{{{NOPE}}}",
    html: '<p>Hi {{{FIRST_NAME|there}}} {{{LAST_NAME|friend}}} on {{{plan}}}</p>{{{NOPE}}}<a href="{{{UNSUBSCRIBE_URL}}}">bye</a>',
    text: "Hi {{{FIRST_NAME|there}}} {{{LAST_NAME|friend}}} on {{{plan}}} {{{NOPE}}}",
  });

  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");
  const [email] = await emailsOf(broadcastId);
  if (!email?.bodyCiphertext || !email.bodyIv || !email.bodyWrappedDek) throw new Error("no body");
  const body = await decryptEmailBody(
    {
      ciphertext: email.bodyCiphertext,
      iv: email.bodyIv,
      wrappedDek: email.bodyWrappedDek,
      keyVersion: email.bodyKeyVersion ?? 0,
    },
    keyring,
    { teamId: email.teamId, rowId: email.id },
  );
  // Hostile name and property escaped in html, raw in text; null field →
  // fallback; unknown property token resolves to "" (never leaked); unsubscribe
  // URL still swapped in.
  expect(body.html).toContain("Hi &lt;b&gt;Ada&lt;/b&gt; friend on &lt;b&gt;pro&lt;/b&gt;");
  expect(body.html).not.toContain("{{{NOPE}}}");
  expect(body.html).toContain(`${BASE_URL}/unsubscribe/`);
  expect(body.html).not.toContain("{{{UNSUBSCRIBE_URL}}}");
  expect(body.text).toBe("Hi <b>Ada</b> friend on <b>pro</b> ");
  // The subject is a header, not markup: merged per recipient, never escaped.
  expect(email.subject).toBe("<b>Ada</b>, your <b>pro</b> plan");
});

async function seedTopicTeam(
  label: string,
  defaultSubscribed: boolean,
): Promise<{ teamId: string; topicId: string; ids: Record<string, string> }> {
  const { teamId: tId, ids } = await seedTeam(label, [
    { email: `${label}-default@example.com` },
    { email: `${label}-out@example.com` },
    { email: `${label}-in@example.com` },
  ]);
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId: tId, name: label, defaultSubscribed })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  await db.insert(schema.contactTopicSubscriptions).values([
    { contactId: ids[`${label}-out@example.com`] as string, topicId: topic.id, subscribed: false },
    { contactId: ids[`${label}-in@example.com`] as string, topicId: topic.id, subscribed: true },
  ]);
  return { teamId: tId, topicId: topic.id, ids };
}

it("opt-in topic: default (no row) and explicit-in send; explicit opt-out is skipped", async () => {
  const { teamId: tId, topicId } = await seedTopicTeam("optin", true);
  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@optin.dev>",
    topicId,
  });

  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");

  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.to[0]).sort()).toEqual([
    "optin-default@example.com",
    "optin-in@example.com",
  ]);
  // The per-recipient token is topic-scoped.
  const first = rows[0];
  if (!first?.bodyCiphertext || !first.bodyIv || !first.bodyWrappedDek) throw new Error("no body");
  const body = await decryptEmailBody(
    {
      ciphertext: first.bodyCiphertext,
      iv: first.bodyIv,
      wrappedDek: first.bodyWrappedDek,
      keyVersion: first.bodyKeyVersion ?? 0,
    },
    keyring,
    { teamId: first.teamId, rowId: first.id },
  );
  const token = body.html?.match(new RegExp(`${BASE_URL}/unsubscribe/([^"]+)`))?.[1] ?? "";
  expect(verifyUnsubscribeToken(token, secretKey)).toEqual({
    contactId: first.contactId,
    topicId,
    emailId: first.id,
  });
});

it("opt-out topic: default (no row) is skipped; only explicit-in sends", async () => {
  const { teamId: tId, topicId } = await seedTopicTeam("optout", false);
  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@optout.dev>",
    topicId,
  });

  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");

  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.to[0]).sort()).toEqual(["optout-in@example.com"]);
});

it("reconcile re-enqueues past-due scheduled and stale sending broadcasts, and finalizes walked ones", async () => {
  const past = new Date(Date.now() - 60 * 60 * 1000);
  const stuck = await insertBroadcast({ scheduledAt: past });
  const stale = await insertBroadcast({ status: "sending", updatedAt: past });
  const fresh = await insertBroadcast({ scheduledAt: new Date(Date.now() + 60_000) });
  // A finished walk whose rows still drain is never re-kicked, only finalized.
  const walked = await insertBroadcast({ status: "sending", updatedAt: past, recipientCount: 0 });

  const enqueued: string[] = [];
  const finalized: string[] = [];
  const requeued = await reconcileStalledBroadcasts(db, {
    enqueue: async (id) => {
      enqueued.push(id);
    },
    finalize: async (id) => {
      finalized.push(id);
    },
  });
  expect(requeued).toBeGreaterThanOrEqual(2);
  expect(enqueued).toContain(stuck);
  expect(enqueued).toContain(stale);
  expect(enqueued).not.toContain(fresh);
  expect(enqueued).not.toContain(walked);
  expect(finalized).toContain(walked);
  expect(finalized).not.toContain(stale);
});

it("a segment broadcast fans out only to matching contacts, composing with the topic filter", async () => {
  const { teamId: tId, ids } = await seedTeam("seg", [
    { email: "vip-in@example.com", properties: { tier: "vip" } },
    { email: "vip-out@example.com", properties: { tier: "vip" } },
    { email: "basic@example.com", properties: { tier: "basic" } },
  ]);
  const [topic] = await db
    .insert(schema.topics)
    .values({ teamId: tId, name: "seg-topic", defaultSubscribed: true })
    .returning({ id: schema.topics.id });
  if (!topic) throw new Error("topic insert failed");
  // vip-out opts out of the topic: the segment matches it, the topic filter must
  // still exclude it — both predicates apply.
  await db.insert(schema.contactTopicSubscriptions).values({
    contactId: ids["vip-out@example.com"] as string,
    topicId: topic.id,
    subscribed: false,
  });
  const [segment] = await db
    .insert(schema.segments)
    .values({
      teamId: tId,
      name: "vips",
      filter: {
        match: "all",
        conditions: [{ field: "property:tier", op: "equals", value: "vip" }],
      },
    })
    .returning({ id: schema.segments.id });
  if (!segment) throw new Error("segment insert failed");

  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@seg.dev>",
    segmentId: segment.id,
    topicId: topic.id,
  });
  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");

  const rows = await emailsOf(broadcastId);
  // basic@ fails the segment; vip-out@ passes the segment but fails the topic.
  expect(rows.map((r) => r.to[0]).sort()).toEqual(["vip-in@example.com"]);
});

it("a foreign-team segment on a broadcast cancels the fan-out, sending nothing", async () => {
  // A tampered/foreign segmentId must never scope (or widen) a send.
  const { teamId: otherTeam } = await seedTeam("foreignseg", []);
  const [foreign] = await db
    .insert(schema.segments)
    .values({ teamId: otherTeam, name: "not-yours", filter: { match: "all", conditions: [] } })
    .returning({ id: schema.segments.id });
  if (!foreign) throw new Error("segment insert failed");
  const broadcastId = await insertBroadcast({ segmentId: foreign.id });
  const { deps, enqueued } = makeDeps();

  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("canceled");
  expect(await statusOf(broadcastId)).toBe("canceled");
  expect(await emailsOf(broadcastId)).toHaveLength(0);
  expect(enqueued).toHaveLength(0);
});

it("a segment fan-out includes manual members alongside filter matches", async () => {
  const { teamId: tId, ids } = await seedTeam("segmem", [
    { email: "match@example.com", properties: { tier: "vip" } },
    { email: "hand-picked@example.com" },
    { email: "outsider@example.com" },
  ]);
  const [segment] = await db
    .insert(schema.segments)
    .values({
      teamId: tId,
      name: "vips-and-picks",
      filter: {
        match: "all",
        conditions: [{ field: "property:tier", op: "equals", value: "vip" }],
      },
    })
    .returning({ id: schema.segments.id });
  if (!segment) throw new Error("segment insert failed");
  await db.insert(schema.segmentMembers).values({
    segmentId: segment.id,
    contactId: ids["hand-picked@example.com"] as string,
  });

  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@segmem.dev>",
    segmentId: segment.id,
  });
  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");

  const rows = await emailsOf(broadcastId);
  expect(rows.map((r) => r.to[0]).sort()).toEqual(["hand-picked@example.com", "match@example.com"]);
});

it("a null-filter (manual) segment fans out to its members only", async () => {
  const { teamId: tId, ids } = await seedTeam("segmanual", [
    { email: "picked@example.com" },
    { email: "unpicked@example.com" },
  ]);
  const [segment] = await db
    .insert(schema.segments)
    .values({ teamId: tId, name: "manual", filter: null })
    .returning({ id: schema.segments.id });
  if (!segment) throw new Error("segment insert failed");
  await db.insert(schema.segmentMembers).values({
    segmentId: segment.id,
    contactId: ids["picked@example.com"] as string,
  });

  const broadcastId = await insertBroadcast({
    teamId: tId,
    from: "Acme <hi@segmanual.dev>",
    segmentId: segment.id,
  });
  expect(await sendBroadcast(db, makeDeps().deps, { broadcastId })).toBe("sent");
  expect((await emailsOf(broadcastId)).map((r) => r.to[0])).toEqual(["picked@example.com"]);
});

it("applyMergeFields only lets web/mail URLs open an href or src; anything else falls back", () => {
  const contact = {
    email: "ada@example.com",
    firstName: null,
    lastName: null,
    properties: {
      site: "https://ada.example/?a=1&b=2",
      evil: "javascript:alert(1)",
      data: "data:text/html,hi",
      mail: "mailto:ada@example.com",
    },
  };
  const html = (s: string) => applyMergeFields(s, contact, { html: true });
  expect(html('<a href="{{{site}}}">x</a>')).toBe(
    '<a href="https://ada.example/?a=1&amp;b=2">x</a>',
  );
  expect(html('<a href="{{{mail}}}">x</a>')).toBe('<a href="mailto:ada@example.com">x</a>');
  expect(html('<a href="{{{evil}}}">x</a>')).toBe('<a href="">x</a>');
  expect(html('<a href="{{{evil|https://safe.example}}}">x</a>')).toBe(
    '<a href="https://safe.example">x</a>',
  );
  expect(html('<img src="{{{data}}}">')).toBe('<img src="">');
  expect(html("<a href='{{{evil}}}'>x</a>")).toBe("<a href=''>x</a>");
  // Outside a URL slot the value is ordinary escaped text; a fixed scheme
  // ahead of the token cannot be overridden either.
  expect(html("<p>{{{evil}}}</p>")).toBe("<p>javascript:alert(1)</p>");
  expect(html('<a href="https://x.example/{{{evil}}}">x</a>')).toBe(
    '<a href="https://x.example/javascript:alert(1)">x</a>',
  );
  expect(applyMergeFields('href="{{{evil}}}"', contact, { html: false })).toBe(
    'href="javascript:alert(1)"',
  );
});

it("a region with no room parks the whole fan-out instead of deferring it", async () => {
  const broadcastId = await insertBroadcast();
  const rescheduled: Date[] = [];
  const { controls } = fakeControls(0);
  const { deps, enqueued } = makeDeps({
    reschedule: async (_id, at) => {
      rescheduled.push(at);
    },
    sesQuota: controls,
  });
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
  expect(rescheduled).toEqual([]);
  expect(enqueued).toEqual([]);
  const rows = await emailsOf(broadcastId);
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.latestStatus === "queued_quota")).toBe(true);
});

it("defers the fan-out while the sender domain's region is held by the platform breaker", async () => {
  await db.insert(schema.regionBreakers).values({ region: "us-east-1", paused: true });
  const broadcastId = await insertBroadcast();
  const rescheduled: Date[] = [];
  const mail = captureMailer();
  const { deps, enqueued } = makeDeps({
    reschedule: async (_id, at) => {
      rescheduled.push(at);
    },
    ...mail,
  });
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("deferred");
  // Said once, however many waits the hold lasts.
  expect(await sendBroadcast(db, deps, { broadcastId })).toBe("deferred");
  expect(rescheduled).toHaveLength(2);
  expect(mail.sends.map((s) => s.subject)).toEqual(["Your broadcast is waiting to send"]);
  expect(mail.sends[0]?.text).toContain("Delivery is paused for now and resumes automatically");
  expect(mail.sends[0]?.text).not.toMatch(/platform|us-east-1|rates?\b|bounce|complaint/i);
  expect(mail.sends[0]?.text).toContain(`${BASE_URL}/broadcasts/${broadcastId}`);
  expect(enqueued).toEqual([]);
  const [row] = await db
    .select({ status: schema.broadcasts.status })
    .from(schema.broadcasts)
    .where(eq(schema.broadcasts.id, broadcastId));
  expect(row?.status).toBe("scheduled");
  await db.delete(schema.regionBreakers);
});

it("fans out under a pause that holds only other teams' broadcasts, and waits under one that holds its team's", async () => {
  await db
    .insert(schema.regionBreakers)
    .values({ region: "us-east-1", paused: true, heldTeams: [randomUUID()] });
  const flowing = await insertBroadcast();
  const { deps, enqueued } = makeDeps();
  expect(await sendBroadcast(db, deps, { broadcastId: flowing })).toBe("sent");
  expect(enqueued).toHaveLength(2);
  await db.update(schema.regionBreakers).set({ heldTeams: [teamId] });
  const held = await insertBroadcast();
  const rescheduled: Date[] = [];
  const waiting = makeDeps({
    reschedule: async (_id, at) => {
      rescheduled.push(at);
    },
  });
  expect(await sendBroadcast(db, waiting.deps, { broadcastId: held })).toBe("deferred");
  expect(rescheduled).toHaveLength(1);
  expect(waiting.enqueued).toEqual([]);
  await db.delete(schema.regionBreakers);
});

describe("new-domain warm-up", () => {
  // One instant per test: the warm-up counts per UTC day, and a rollover
  // between seeding a counter and the fan-out would read a fresh day.
  const NOW = new Date("2026-10-09T10:00:00Z");
  beforeAll(async () => {
    await db.insert(schema.instanceSettings).values({ id: 1, warmupEnabled: true });
  });
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("cloud fan-out from a young domain sends up to its warm-up and parks the rest without a quota notice", async () => {
    const { teamId: wTeamId } = await seedTeam("warmbc", [
      { email: "w1@example.com" },
      { email: "w2@example.com" },
      { email: "w3@example.com" },
    ]);
    await db
      .update(schema.domains)
      .set({ registeredAt: new Date(NOW.getTime() - 2 * 3600_000), ageSource: "rdap" })
      .where(eq(schema.domains.teamId, wTeamId));
    // 98 of the registration day's 100 are spent: room for 2 of 3.
    await db
      .insert(schema.domainWarmupUsage)
      .values({ registrableDomain: "warmbc.dev", day: utcDay(NOW), accepted: 98 });
    const broadcastId = await insertBroadcast({ teamId: wTeamId, from: "Acme <hi@warmbc.dev>" });
    const mail = captureMailer();
    const { deps, enqueued } = makeDeps({ isCloud: true, ...mail });

    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
    const rows = await emailsOf(broadcastId);
    const queued = rows.filter((r) => r.latestStatus === "queued");
    expect(queued).toHaveLength(2);
    expect(rows.filter((r) => r.latestStatus === "queued_quota")).toMatchObject([
      { parkReason: "warmup" },
    ]);
    expect(enqueued.sort()).toEqual(queued.map((r) => r.id).sort());
    // The plan's unit for the held row went back.
    const [counter] = await db
      .select()
      .from(schema.usageCounters)
      .where(eq(schema.usageCounters.teamId, wTeamId));
    expect(counter?.accepted).toBe(2);
    expect(mail.sends.filter((s) => /quota/i.test(s.subject))).toEqual([]);
  });

  it("cloud fan-out from a young domain parks what its team's other young domain already spent of their shared day", async () => {
    const { teamId: pTeamId } = await seedTeam("poolbc", [
      { email: "p1@example.com" },
      { email: "p2@example.com" },
      { email: "p3@example.com" },
    ]);
    const [other] = await db
      .insert(schema.domains)
      .values({
        teamId: pTeamId,
        name: "poolbc-two.dev",
        region: "us-east-1",
        status: "verified",
        verifiedAt: NOW,
      })
      .returning({ id: schema.domains.id });
    if (!other) throw new Error("domain insert failed");
    await db
      .update(schema.domains)
      .set({ registeredAt: new Date(NOW.getTime() - 2 * 3600_000), ageSource: "rdap" })
      .where(eq(schema.domains.teamId, pTeamId));
    // 98 of the registration day's 100 already went out from the other domain.
    const cap = await warmupCap(db, { teamId: pTeamId, domainId: other.id, at: NOW });
    if (!cap) throw new Error("no warm-up cap");
    await reserveWarmup(db, cap, 98, utcDay(NOW));
    const broadcastId = await insertBroadcast({ teamId: pTeamId, from: "Acme <hi@poolbc.dev>" });
    const { deps, enqueued } = makeDeps({ isCloud: true });

    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
    const rows = await emailsOf(broadcastId);
    const queued = rows.filter((r) => r.latestStatus === "queued");
    expect(queued).toHaveLength(2);
    expect(rows.filter((r) => r.latestStatus === "queued_quota")).toMatchObject([
      { parkReason: "warmup" },
    ]);
    expect(enqueued.sort()).toEqual(queued.map((r) => r.id).sort());
  });
});

describe("new-account limit", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.update(schema.instanceSettings).set({ newAccountFirstDay: null });
  });

  it("cloud fan-out sends up to a new team's first-day limit and parks the rest for it", async () => {
    vi.stubEnv("IS_CLOUD", "true");
    await db
      .insert(schema.instanceSettings)
      .values({ id: 1, newAccountFirstDay: 2 })
      .onConflictDoUpdate({ target: schema.instanceSettings.id, set: { newAccountFirstDay: 2 } });
    const { teamId: nTeamId } = await seedTeam("newacct", [
      { email: "n1@example.com" },
      { email: "n2@example.com" },
      { email: "n3@example.com" },
      { email: "n4@example.com" },
    ]);
    await db
      .update(schema.domains)
      .set({ warmupTrustedAt: new Date() })
      .where(eq(schema.domains.teamId, nTeamId));
    const broadcastId = await insertBroadcast({ teamId: nTeamId, from: "Acme <hi@newacct.dev>" });
    const { deps, enqueued } = makeDeps({ isCloud: true });

    expect(await sendBroadcast(db, deps, { broadcastId })).toBe("sent");
    const rows = await emailsOf(broadcastId);
    const queued = rows.filter((r) => r.latestStatus === "queued");
    expect(queued).toHaveLength(2);
    expect(rows.filter((r) => r.latestStatus === "queued_quota")).toMatchObject([
      { parkReason: "new_account" },
      { parkReason: "new_account" },
    ]);
    expect(enqueued.sort()).toEqual(queued.map((r) => r.id).sort());
  });
});
