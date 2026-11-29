import { randomBytes, randomUUID } from "node:crypto";
import {
  type AbuseJudge,
  EnvKeyring,
  encryptEmailBody,
  type JudgeVerdict,
  MONITOR_SETTING_DEFAULTS,
  type MonitorSettings,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb, digestCounts } from "@millionsend/test-utils";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { judgeSample } from "../src/handlers/abuse-judge.js";
import { sendEmail } from "../src/handlers/send-email.js";

let db: Db;
let close: () => Promise<void>;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));
const FIRST_SEND = new Date("2026-10-09T12:00:00Z");
const JUDGED = new Date(FIRST_SEND.getTime() + 3 * 60_000);

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db.insert(schema.user).values([
    { id: "op", name: "Operator", email: "op@example.com", createdAt: new Date(0) },
    { id: "owner", name: "Owner", email: "owner@lure.example", createdAt: FIRST_SEND },
  ]);
});
afterAll(() => close());

const PHISHING_JUDGE: AbuseJudge = {
  provider: "typesafe",
  model: "fake-model",
  judge: async () => ({
    score: 96,
    verdict: "abuse",
    categories: ["brand_impersonation"],
    impersonatedBrand: null,
    reasons: ["impersonation", "off_domain_lure"],
    language: "en",
  }),
};

async function email(teamId: string, latestStatus: "sent" | "queued"): Promise<string> {
  const id = randomUUID();
  const body = await encryptEmailBody(
    {
      html: '<p>Your account is locked. <a href="https://secure-login.example">Verify</a></p>',
      text: null,
    },
    keyring,
    { teamId, rowId: id },
  );
  await db.insert(schema.emails).values({
    id,
    teamId,
    from: "Support <no-reply@lure.example>",
    to: ["victim@example.org"],
    subject: "Action required",
    latestStatus,
    bodyCiphertext: body.ciphertext,
    bodyIv: body.iv,
    bodyWrappedDek: body.wrappedDek,
    bodyKeyVersion: body.keyVersion,
  });
  return id;
}

// A new free team's first campaign posed as a brand: the judge scored the
// first sampled message 96 (brand_impersonation) minutes after SES took it,
// and the team went on sending until a person stepped in.
it("holds a new team on its first phishing verdict, and parks what it sends next", async () => {
  const teamId = await createTeam(db, "lure");
  await db.insert(schema.teamMembers).values({ teamId, userId: "owner", role: "owner" });
  await db.insert(schema.teamMonitor).values({ teamId, sentTotal: 1, firstSendAt: FIRST_SEND });
  const [sample] = await db
    .insert(schema.monitorSamples)
    .values({ teamId, emailId: await email(teamId, "sent"), kind: "first_sends" })
    .returning({ id: schema.monitorSamples.id });

  const mails: { to: string; kind: string; text: string }[] = [];
  const tenants: string[] = [];
  expect(
    await judgeSample(
      db,
      {
        judge: PHISHING_JUDGE,
        keyring,
        settings: async () => MONITOR_SETTING_DEFAULTS,
        mailer: { send: async (to, m) => void mails.push({ to, kind: m.kind, text: m.text }) },
        appBaseUrl: "https://app.example.test",
        now: () => JUDGED,
        syncTenant: async (id) => void tenants.push(id),
      },
      { sampleId: sample?.id ?? "" },
    ),
  ).toBe("judged");

  const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
  expect(team).toMatchObject({ suspendedAt: JUDGED, suspensionReason: "review" });
  expect(tenants).toEqual([teamId]);
  // The operator hears at once; the owner never does.
  expect(mails).toMatchObject([{ to: "op@example.com", kind: "monitor.team_held" }]);
  expect(mails[0]?.text).toContain(`https://app.example.test/console/safety/${teamId}`);
  expect(mails[0]?.text).toContain("96 (brand_impersonation, impersonation, off_domain_lure)");
  expect(mails[0]?.text).toContain("This one verdict held the team: the hold score is 90.");

  const next = await email(teamId, "queued");
  const ses = {
    sendRaw: async () => {
      throw new Error("a held team's mail reached SES");
    },
  };
  expect(await sendEmail(db, { keyring, ses }, { emailId: next })).toBe("parked");
  const [parked] = await db.select().from(schema.emails).where(eq(schema.emails.id, next));
  expect(parked?.latestStatus).toBe("queued_quota");
});

it("tells the operator of a team it holds once, with no alert beside it, and pauses nothing", async () => {
  const teamId = await createTeam(db, "lure-hot");
  await db.insert(schema.teamMembers).values({ teamId, userId: "owner", role: "owner" });
  // Earlier verdicts already carry the risk past the alert and pause lines.
  await db.insert(schema.teamMonitor).values({
    teamId,
    sentTotal: 1,
    firstSendAt: FIRST_SEND,
    riskNum: 20,
    riskDen: 20,
    riskUpdatedAt: JUDGED,
  });
  const [sample] = await db
    .insert(schema.monitorSamples)
    .values({ teamId, emailId: await email(teamId, "sent"), kind: "first_sends" })
    .returning({ id: schema.monitorSamples.id });
  const mails: { to: string; kind: string }[] = [];
  await judgeSample(
    db,
    {
      judge: PHISHING_JUDGE,
      keyring,
      settings: async () => MONITOR_SETTING_DEFAULTS,
      mailer: { send: async (to, m) => void mails.push({ to, kind: m.kind }) },
      now: () => JUDGED,
    },
    { sampleId: sample?.id ?? "" },
  );
  expect(mails).toEqual([{ to: "op@example.com", kind: "monitor.team_held" }]);
  expect(await digestCounts(db, teamId)).toEqual({});
  const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
  expect(team).toMatchObject({ suspensionReason: "review", broadcastsPausedByOperatorAt: null });
});

// The first phishing campaign the monitor judged, verdict by verdict: one
// test message, then the campaign, every message sampled in the first window.
const LURE = ["impersonation", "off_domain_lure"];
const BULK_LURE = [...LURE, "unsolicited_bulk"];
const BRAND = ["brand_impersonation"];
const INCIDENT: Pick<JudgeVerdict, "score" | "verdict" | "categories" | "reasons">[] = [
  { score: 38, verdict: "clean", categories: [], reasons: [] },
  { score: 15, verdict: "clean", categories: [], reasons: [] },
  { score: 13, verdict: "clean", categories: [], reasons: [] },
  { score: 41, verdict: "clean", categories: [], reasons: ["off_domain_lure"] },
  { score: 42, verdict: "clean", categories: [], reasons: ["off_domain_lure"] },
  { score: 96, verdict: "abuse", categories: BRAND, reasons: LURE },
  { score: 95, verdict: "abuse", categories: BRAND, reasons: LURE },
  { score: 83, verdict: "abuse", categories: BRAND, reasons: BULK_LURE },
  { score: 84, verdict: "abuse", categories: BRAND, reasons: BULK_LURE },
  { score: 69, verdict: "abuse", categories: BRAND, reasons: LURE },
  { score: 80, verdict: "abuse", categories: BRAND, reasons: BULK_LURE },
];

it("replays the first phishing campaign: held on its 5th message, or its 10th by the repeat hold alone", async () => {
  const holdMails: string[] = [];
  /** The campaign message whose verdict held the team; 0 is the test message. */
  async function heldOn(slug: string, settings: MonitorSettings): Promise<number | null> {
    const teamId = await createTeam(db, slug);
    await db
      .update(schema.teams)
      .set({ createdAt: new Date(FIRST_SEND.getTime() - 3600_000) })
      .where(eq(schema.teams.id, teamId));
    await db.insert(schema.teamMonitor).values({ teamId, sentTotal: 1, firstSendAt: FIRST_SEND });
    for (const [i, verdict] of INCIDENT.entries()) {
      const at = new Date(FIRST_SEND.getTime() + i * 60_000);
      const [sample] = await db
        .insert(schema.monitorSamples)
        .values({
          teamId,
          emailId: await email(teamId, "sent"),
          kind: "first_sends",
          createdAt: at,
        })
        .returning({ id: schema.monitorSamples.id });
      const judge: AbuseJudge = {
        provider: "typesafe",
        model: "fake-model",
        judge: async () => ({ ...verdict, impersonatedBrand: null, language: "other" }),
      };
      await judgeSample(
        db,
        {
          judge,
          keyring,
          settings: async () => settings,
          now: () => at,
          mailer: {
            send: async (_to, m) => {
              if (m.kind === "monitor.team_held") holdMails.push(m.text);
            },
          },
        },
        { sampleId: sample?.id ?? "" },
      );
      const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, teamId));
      if (team?.suspensionReason === "review") return i;
    }
    return null;
  }
  expect(await heldOn("incident", MONITOR_SETTING_DEFAULTS)).toBe(5);
  expect(holdMails.pop()).toContain("This one verdict held the team: the hold score is 90.");
  // A hold score out of the campaign's reach leaves the repeat hold to act.
  expect(await heldOn("incident-repeat", { ...MONITOR_SETTING_DEFAULTS, holdScore: 100 })).toBe(10);
  expect(holdMails.pop()).toContain(
    "This verdict held the team as its phishing-type verdict number 5 at or above 80 within 7 days.",
  );
});

const HOUR = 3_600_000;
const CONFIRM_LURE: JudgeVerdict = {
  score: 93,
  verdict: "abuse",
  categories: ["phishing_credentials"],
  impersonatedBrand: null,
  reasons: ["harvests_secrets"],
  language: "en",
};

/** A new team created `ageHours` ago, sending from an aged verified domain. */
async function agedTeam(slug: string, ageHours: number) {
  const now = Date.now();
  const teamId = await createTeam(db, slug);
  await db
    .update(schema.teams)
    .set({ createdAt: new Date(now - ageHours * HOUR) })
    .where(eq(schema.teams.id, teamId));
  await db
    .insert(schema.teamMonitor)
    .values({ teamId, sentTotal: 1, firstSendAt: new Date(now - HOUR) });
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: `${slug}.example`,
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(now),
      registeredAt: new Date(now - 900 * 24 * HOUR),
    })
    .returning({ id: schema.domains.id });
  return { teamId, domainId: domain?.id ?? "", slug };
}

/** A queued confirmation email waiting on its screening verdict. */
async function screenedMail(
  t: { teamId: string; domainId: string; slug: string },
  broadcastId: string | null = null,
  extra = "",
) {
  const id = randomUUID();
  const body = await encryptEmailBody(
    {
      html: `<p>Confirm your address <a href="https://confirm-page.example/c">here</a></p>${extra}`,
      text: null,
    },
    keyring,
    { teamId: t.teamId, rowId: id },
  );
  await db.insert(schema.emails).values({
    id,
    teamId: t.teamId,
    domainId: t.domainId,
    broadcastId,
    from: `App <hi@${t.slug}.example>`,
    to: ["member@example.org"],
    subject: "Confirm your e-mail",
    latestStatus: "queued",
    bodyCiphertext: body.ciphertext,
    bodyIv: body.iv,
    bodyWrappedDek: body.wrappedDek,
    bodyKeyVersion: body.keyVersion,
  });
  const [sample] = await db
    .insert(schema.monitorSamples)
    .values({
      teamId: t.teamId,
      emailId: id,
      broadcastId,
      kind: broadcastId ? "broadcast_copy" : "first_sends",
      screening: true,
    })
    .returning({ id: schema.monitorSamples.id });
  return { emailId: id, sampleId: sample?.id ?? "" };
}

const judgeWith = (sampleId: string, verdict: JudgeVerdict = CONFIRM_LURE, screening = true) =>
  db
    .update(schema.monitorSamples)
    .set({ screening })
    .where(eq(schema.monitorSamples.id, sampleId))
    .then(() =>
      judgeSample(
        db,
        {
          judge: { provider: "typesafe", model: "fake-model", judge: async () => verdict },
          keyring,
          settings: async () => MONITOR_SETTING_DEFAULTS,
        },
        { sampleId },
      ),
    );
const suspended = async (teamId: string) =>
  (await db.select().from(schema.teams).where(eq(schema.teams.id, teamId)))[0]?.suspensionReason ??
  null;
const sparedHold = async (sampleId: string) =>
  (
    await db
      .select({ sparedHold: schema.monitorSamples.sparedHold })
      .from(schema.monitorSamples)
      .where(eq(schema.monitorSamples.id, sampleId))
  )[0]?.sparedHold;

it("parks a new team's screened mail instead of holding it once the team is two days old", async () => {
  const t = await agedTeam("aged-notices", 72);
  const first = await screenedMail(t);
  expect(await judgeWith(first.sampleId)).toBe("judged");
  expect(await suspended(t.teamId)).toBeNull();
  expect(await sparedHold(first.sampleId)).toBe("age");
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });
  const ses = {
    sendRaw: async () => {
      throw new Error("a parked email reached SES");
    },
  };
  const monitor = {
    samplingKey: Buffer.alloc(32, 7),
    settings: async () => MONITOR_SETTING_DEFAULTS,
    enqueueJudge: async () => {},
  };
  expect(await sendEmail(db, { keyring, ses, monitor }, { emailId: first.emailId })).toBe("parked");
  const [parked] = await db.select().from(schema.emails).where(eq(schema.emails.id, first.emailId));
  expect(parked).toMatchObject({ latestStatus: "queued_quota", parkReason: "destination" });

  // While that park waits on a person, the next lure holds the team.
  const second = await screenedMail(t);
  await judgeWith(second.sampleId);
  expect(await suspended(t.teamId)).toBe("review");
});

it("holds a new team as before under two days old, on a broadcast, a sure brand lure or mail already sent", async () => {
  const young = await agedTeam("aged-young", 24);
  await judgeWith((await screenedMail(young)).sampleId);
  expect(await suspended(young.teamId)).toBe("review");

  const brand = await agedTeam("aged-brand", 72);
  await judgeWith((await screenedMail(brand)).sampleId, {
    ...CONFIRM_LURE,
    score: 96,
    categories: ["brand_impersonation"],
  });
  expect(await suspended(brand.teamId)).toBe("review");

  const after = await agedTeam("aged-after", 72);
  await judgeWith((await screenedMail(after)).sampleId, CONFIRM_LURE, false);
  expect(await suspended(after.teamId)).toBe("review");

  const bulk = await agedTeam("aged-broadcast", 72);
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({
      teamId: bulk.teamId,
      from: "App <news@aged-broadcast.example>",
      subject: "News",
      html: "<p>Hi</p>",
      status: "sending",
    })
    .returning({ id: schema.broadcasts.id });
  await judgeWith((await screenedMail(bulk, broadcast?.id ?? null)).sampleId);
  expect(await suspended(bulk.teamId)).toBe("review");

  const pix = await agedTeam("aged-pix", 72);
  await judgeWith(
    (
      await screenedMail(
        pix,
        null,
        "<p>00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D</p>",
      )
    ).sampleId,
  );
  expect(await suspended(pix.teamId)).toBe("review");

  // Screening let it go while the judge was failing: the late verdict has nothing to park.
  const sent = await agedTeam("aged-sent", 72);
  const out = await screenedMail(sent);
  await db
    .update(schema.emails)
    .set({ latestStatus: "sent", sentAt: new Date() })
    .where(eq(schema.emails.id, out.emailId));
  await judgeWith(out.sampleId);
  expect(await suspended(sent.teamId)).toBe("review");
  expect(await sparedHold(out.sampleId)).toBeNull();
});

it("counts a spared park the team deleted as still waiting, so the next lure holds", async () => {
  const t = await agedTeam("aged-deleted", 72);
  const first = await screenedMail(t);
  await judgeWith(first.sampleId);
  expect(await sparedHold(first.sampleId)).toBe("age");
  await db.delete(schema.emails).where(eq(schema.emails.id, first.emailId));
  await judgeWith((await screenedMail(t)).sampleId);
  expect(await suspended(t.teamId)).toBe("review");
});

it("spares no hold-type verdict once the team was held or had a spare released", async () => {
  const t = await agedTeam("aged-spent", 72);
  await db
    .update(schema.teamMonitor)
    .set({ heldAt: new Date(Date.now() - HOUR) })
    .where(eq(schema.teamMonitor.teamId, t.teamId));
  const mail = await screenedMail(t);
  await judgeWith(mail.sampleId);
  expect(await sparedHold(mail.sampleId)).toBeNull();
  expect(await digestCounts(db, t.teamId)).toEqual({});
});
