import { randomUUID } from "node:crypto";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MonitorDeps, sampleAcceptedEmail } from "../src/abuse-monitor.js";
import { contentKey } from "../src/campaign-fingerprints.js";
import { MONITOR_SETTING_DEFAULTS } from "../src/monitor-settings.js";
import { screenBeforeSend } from "../src/screening.js";
import { FLOOD_SENDS_PER_MINUTE, noteTransactionalSends } from "../src/send-flood.js";

const S = MONITOR_SETTING_DEFAULTS;
const NOW = new Date("2026-10-11T12:00:00Z");
const FROM = "News <news@acme.example>";
const SUBJECT = "This week at Acme";
const body = (name: string, order: string) => ({
  html: `<p>Olá ${name},</p><p>Your weekly digest is here: new arrivals, store hours and the order ${order} you asked about. Reply with any question.</p>`,
  text: null,
});
const keyFor = (to: string, name: string, order = "1001") =>
  contentKey({
    from: FROM,
    replyTo: null,
    subject: SUBJECT,
    ...body(name, order),
    to: [to],
    destinations: [],
    attachments: 0,
  });

let db: Db;
let close: () => Promise<void>;
const judged: string[] = [];
const monitor: MonitorDeps = {
  samplingKey: Buffer.alloc(32),
  settings: async () => S,
  enqueueJudge: async (id) => {
    judged.push(id);
  },
};

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

describe("the content key", () => {
  it("is one key for every copy of a template, whatever the recipient's name or the numbers", () => {
    expect(keyFor("ana@example.org", "Ana", "1001")).toBe(
      keyFor("joao.silva@example.net", "João", "2002"),
    );
  });

  it("changes with what a lure would swap: a link host, a phone number, an address, the sender", () => {
    const base = keyFor("ana@example.org", "Ana");
    const variant = (patch: Partial<Parameters<typeof contentKey>[0]>) =>
      contentKey({
        from: FROM,
        replyTo: null,
        subject: SUBJECT,
        ...body("Ana", "1001"),
        to: ["ana@example.org"],
        destinations: [],
        attachments: 0,
        ...patch,
      });
    const html = body("Ana", "1001").html;
    expect(variant({ html: `${html}<a href="https://pay.example.net/x">Pay</a>` })).not.toBe(base);
    expect(variant({ html: `${html}<p>WhatsApp +55 11 98765-4321</p>` })).not.toBe(base);
    expect(variant({ html: `${html}<p>Pix: pay@other.example</p>` })).not.toBe(base);
    expect(variant({ from: "News <news@other.example>" })).not.toBe(base);
    expect(variant({ subject: "Your account is locked" })).not.toBe(base);
    // A redirect target or form action screening resolved, not the wrapper's host.
    expect(variant({ destinations: ["login-phish.example"] })).not.toBe(base);
    expect(variant({ html: `${html}<img src="https://cdn.example.net/b.png">` })).not.toBe(
      variant({ html: `${html}<img src="https://cdn.example.net/a.png">` }),
    );
    expect(variant({ html: `${html}<img src="https://cdn.example.net/r?id=2">` })).not.toBe(
      variant({ html: `${html}<img src="https://cdn.example.net/r?id=1">` }),
    );
  });

  it("reads every part the judge reads: preheader, hidden text, the text part, a blank HTML part", () => {
    const key = (html: string | null, text: string | null) =>
      contentKey({
        from: FROM,
        replyTo: null,
        subject: SUBJECT,
        html,
        text,
        to: ["a@example.org"],
        destinations: [],
        attachments: 0,
      });
    const hide = (t: string) => `<div style="display:none">${t}</div>`;
    const body = "<p>Your weekly digest is here.</p>";
    expect(key(`${hide("New arrivals inside")}${body}`, null)).not.toBe(
      key(`${hide("Your account is suspended")}${body}`, null),
    );
    expect(key(`${body}${hide("store hours")}`, null)).not.toBe(
      key(`${body}${hide("verify your password")}`, null),
    );
    expect(key(body, "Weekly digest")).not.toBe(key(body, "Your account is suspended"));
    expect(key("", "Weekly digest")).not.toBe(key("", "Your account is suspended"));
  });

  it("masks a short display name only as a whole phrase, and only the first greeting", () => {
    const lure = "<p>Olá Ana,</p><p>Sua conta bancaria foi bloqueada confirme sua senha</p>";
    const bait = "<p>Olá Ana,</p><p></p>";
    const key = (html: string, to: string) =>
      contentKey({
        from: FROM,
        replyTo: null,
        subject: SUBJECT,
        html,
        text: null,
        to: [to],
        destinations: [],
        attachments: 0,
      });
    // Payload words in a recipient's display name stay in the key.
    expect(key(lure, '"sua conta bancaria foi bloqueada confirme senha" <v@example.org>')).not.toBe(
      key(bait, '"sua conta bancaria foi bloqueada confirme senha" <v@example.org>'),
    );
    // A two-word display name is a merge field.
    expect(key("<p>Thanks, Ana Souza, for your order.</p>", "Ana Souza <a@example.org>")).toBe(
      key("<p>Thanks, Bruno Lima, for your order.</p>", "Bruno Lima <b@example.org>"),
    );
    // With several recipients no name is masked, and a name is masked once.
    expect(
      key(
        "<p>Hi Ana. Account suspended. Account suspended.</p>",
        '"Account suspended" <a@example.org>',
      ),
    ).not.toBe(key("<p>Hi Ana. Account suspended.</p>", '"Account suspended" <a@example.org>'));
    const two = ['"Pay fee" <a@example.org>', "b@example.org"];
    const multi = (html: string) =>
      contentKey({
        from: FROM,
        replyTo: null,
        subject: SUBJECT,
        html,
        text: null,
        to: two,
        destinations: [],
        attachments: 0,
      });
    expect(multi("<p>Order ready. Pay fee.</p>")).not.toBe(multi("<p>Order ready.</p>"));
    // Only the first greeting eats the words after it.
    expect(key("<p>Dear Ana Maria. Dear store news.</p>", "a@example.org")).not.toBe(
      key("<p>Dear Ana Maria. Dear account suspended.</p>", "a@example.org"),
    );
  });
});

describe("screening a template the judge already read", () => {
  async function firstWindowTeam(slug: string) {
    const teamId = await createTeam(db, slug);
    await db.insert(schema.teamMonitor).values({ teamId, sentTotal: 5, firstSendAt: NOW });
    return teamId;
  }

  async function sample(
    teamId: string,
    key: string,
    fields: Partial<typeof schema.monitorSamples.$inferInsert> = {},
  ) {
    await db.insert(schema.monitorSamples).values({
      teamId,
      kind: "first_sends",
      screening: true,
      status: "judged",
      verdict: "ok",
      score: 10,
      categories: [],
      reasons: [],
      contentKey: key,
      createdAt: new Date(NOW.getTime() - 60_000),
      judgedAt: NOW,
      ...fields,
    });
  }

  async function gate(teamId: string, to: string, name: string) {
    const email = {
      id: randomUUID(),
      teamId,
      domainId: null,
      broadcastId: null,
      from: FROM,
      subject: SUBJECT,
      to: [to],
      cc: null,
      bcc: null,
      replyTo: null,
      inboxId: null,
      threadId: null,
      screenReleasedAt: null,
    };
    await db.insert(schema.emails).values({ ...email, latestStatus: "queued" });
    const decision = await screenBeforeSend(db, monitor, {
      email,
      body: body(name, "3003"),
      sharedInboxDomain: null,
      now: NOW,
    });
    const own = await db
      .select()
      .from(schema.monitorSamples)
      .where(eq(schema.monitorSamples.emailId, email.id));
    return { decision, own };
  }

  it("sends a copy on two clean verdicts without judging it first", async () => {
    const teamId = await firstWindowTeam("key-reuse");
    const key = keyFor("x@example.org", "X");
    await sample(teamId, key);
    await sample(teamId, key);
    const { decision, own } = await gate(teamId, "maria@example.org", "Maria");
    expect(decision).toMatchObject({ action: "send", sample: null });
    expect(own).toEqual([]);
  });

  it("waits on copies already with the judge instead of sending one more", async () => {
    const teamId = await firstWindowTeam("key-pending");
    const key = keyFor("x@example.org", "X");
    await sample(teamId, key);
    await sample(teamId, key, { status: "pending", verdict: null, score: null, judgedAt: null });
    const { decision, own } = await gate(teamId, "maria@example.org", "Maria");
    expect(decision.action).toBe("wait");
    expect(decision.action === "wait" && decision.until).toBeInstanceOf(Date);
    expect(own).toEqual([]);
  });

  it("screens a copy, keyed, while the template has fewer clean verdicts", async () => {
    const teamId = await firstWindowTeam("key-first");
    const key = keyFor("x@example.org", "X");
    await sample(teamId, key);
    const { decision, own } = await gate(teamId, "maria@example.org", "Maria");
    expect(decision).toEqual({ action: "wait", until: null });
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ screening: true, contentKey: key });
  });

  it("screens every copy again after a hold-type verdict on the template or the team today", async () => {
    const onKey = await firstWindowTeam("key-held");
    const key = keyFor("x@example.org", "X");
    await sample(onKey, key);
    await sample(onKey, key);
    await sample(onKey, key, {
      verdict: "abuse",
      score: 95,
      categories: ["credential_phishing"],
      reasons: ["harvests_secrets"],
    });
    const k = await gate(onKey, "maria@example.org", "Maria");
    expect(k.own).toHaveLength(1);

    const onTeam = await firstWindowTeam("team-held");
    await sample(onTeam, key);
    await sample(onTeam, key);
    await sample(onTeam, "another-template", {
      verdict: "abuse",
      score: 95,
      categories: ["credential_phishing"],
      reasons: ["harvests_secrets"],
    });
    const t = await gate(onTeam, "maria@example.org", "Maria");
    expect(t.own).toHaveLength(1);
  });
});

describe("the after-send draw of a template sent on earlier verdicts", () => {
  it("draws one copy every ten minutes past the team cap, keyed", async () => {
    const teamId = await createTeam(db, "key-floor");
    await db.insert(schema.teamMonitor).values({ teamId, sentTotal: 5, firstSendAt: NOW });
    const capped: MonitorDeps = { ...monitor, settings: async () => ({ ...S, teamDailyCap: 0 }) };
    const send = async (at: Date) => {
      const [row] = await db
        .insert(schema.emails)
        .values({
          teamId,
          from: FROM,
          to: ["a@example.org"],
          subject: SUBJECT,
          latestStatus: "sent",
        })
        .returning({ id: schema.emails.id });
      return sampleAcceptedEmail(db, capped, {
        teamId,
        emailId: row?.id ?? "",
        broadcast: false,
        anomalies: 0,
        contentKey: "tmpl",
        now: at,
      });
    };
    expect((await send(NOW)).sampleId).not.toBeNull();
    expect((await send(new Date(NOW.getTime() + 60_000))).sampleId).toBeNull();
    expect((await send(new Date(NOW.getTime() + 11 * 60_000))).sampleId).not.toBeNull();
    // Without a template the cap stands.
    const [row] = await db
      .insert(schema.emails)
      .values({ teamId, from: FROM, to: ["b@example.org"], subject: SUBJECT, latestStatus: "sent" })
      .returning({ id: schema.emails.id });
    expect(
      (
        await sampleAcceptedEmail(db, capped, {
          teamId,
          emailId: row?.id ?? "",
          broadcast: false,
          anomalies: 0,
          now: NOW,
        })
      ).sampleId,
    ).toBeNull();
  });
});

describe("a team's per-minute share of the transactional tier", () => {
  it("demotes what a team enqueues past its share, then starts over the next minute", () => {
    const t0 = 1_000_000;
    let past = false;
    for (let i = 0; i < FLOOD_SENDS_PER_MINUTE; i++) past = noteTransactionalSends("flood", 1, t0);
    expect(past).toBe(false);
    expect(noteTransactionalSends("flood", 1, t0 + 1)).toBe(true);
    expect(noteTransactionalSends("quiet", 1, t0 + 1)).toBe(false);
    expect(noteTransactionalSends("flood", 1, t0 + 60_000)).toBe(false);
  });
});
