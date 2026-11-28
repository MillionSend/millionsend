import { randomBytes, randomUUID } from "node:crypto";
import {
  type AbuseJudge,
  deriveUnsubscribeKey,
  EnvKeyring,
  encryptEmailBody,
  MONITOR_SETTING_DEFAULTS,
  type MonitorDeps,
  releaseWaitingEmails,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb, digestCounts } from "@millionsend/test-utils";
import { and, asc, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { judgeSample } from "../src/handlers/abuse-judge.js";
import { drainQuotaParked } from "../src/handlers/cron.js";
import { type BroadcastDeps, sendBroadcast } from "../src/handlers/send-broadcast.js";
import { type SendDeps, sendEmail } from "../src/handlers/send-email.js";

/**
 * New destinations are judged before SES at every tier: what counts as new,
 * what clears it, and what a phishing verdict on one does past the new tier.
 */

let db: Db;
let close: () => Promise<void>;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));
const DAY = 86_400_000;
const PLATFORM = new Set(["millionsend.test"]);
const unsubscribeSecretKey = deriveUnsubscribeKey(randomBytes(32));
let sesCalls: string[];
let mails: { kind: string; text: string }[];
let resent: string[];
let fanOuts: string[];

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db
    .insert(schema.user)
    .values({ id: "op", name: "Operator", email: "op@example.com", createdAt: new Date(0) });
});
afterAll(() => close());
beforeEach(() => {
  sesCalls = [];
  mails = [];
  resent = [];
  fanOuts = [];
});

const monitor: MonitorDeps = {
  samplingKey: Buffer.alloc(32, 7),
  settings: async () => MONITOR_SETTING_DEFAULTS,
  enqueueJudge: async () => {},
};
const sendDeps: SendDeps = {
  keyring,
  ses: {
    sendRaw: async ({ emailId }) => {
      sesCalls.push(emailId);
      return { messageId: `mid-${emailId}` };
    },
  },
  monitor,
  platformDomains: PLATFORM,
  unsubscribe: { secretKey: unsubscribeSecretKey, baseUrl: "https://app.millionsend.test" },
};

const verdict = (score: number, phishing = true): AbuseJudge => ({
  provider: "typesafe",
  model: "fake-model",
  judge: async () => ({
    score,
    ...(phishing
      ? {
          verdict: "abuse" as const,
          categories: ["phishing_credentials"],
          reasons: ["impersonation"],
        }
      : { verdict: "clean" as const, categories: [], reasons: [] }),
    impersonatedBrand: null,
    language: "en",
  }),
});

/** The judge's read of a product's own reset mail: a credential link off the verified domains, no brand claimed. */
const credentialOnly = (score: number): AbuseJudge => ({
  provider: "typesafe",
  model: "fake-model",
  judge: async () => ({
    score,
    verdict: "abuse" as const,
    categories: ["phishing_credentials"],
    reasons: ["off_domain_lure", "harvests_secrets"],
    impersonatedBrand: null,
    language: "en",
  }),
});

/** The judge's read of a product's own billing reminder: a payment link off the verified domains, no brand claimed. */
const billingOnly: AbuseJudge = {
  provider: "typesafe",
  model: "fake-model",
  judge: async () => ({
    score: 91,
    verdict: "abuse" as const,
    categories: ["payment_redirect"],
    reasons: ["off_domain_lure"],
    impersonatedBrand: null,
    language: "en",
  }),
};

/** A Pix "copia e cola" payload, as a payment request pastes it into the mail. */
const PIX =
  "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D";

const judge = (
  sampleId: string,
  answer: AbuseJudge,
  linkYoung: boolean | null = false,
  linkAged: boolean | null = linkYoung === null ? null : !linkYoung,
) =>
  judgeSample(
    db,
    {
      judge: answer,
      keyring,
      settings: async () => MONITOR_SETTING_DEFAULTS,
      mailer: { send: async (_to, m) => void mails.push({ kind: m.kind, text: m.text }) },
      enqueueSend: async (emailId) => void resent.push(emailId),
      enqueueBroadcast: async (broadcastId) => void fanOuts.push(broadcastId),
      platformDomains: PLATFORM,
      linkDomainYoung: async () => linkYoung,
      linkDomainAged: async () => linkAged,
    },
    { sampleId },
  );

/** A team of a tier: Established (or Trusted), or New in its first window. */
async function team(slug: string, tier: "new" | "established" | "trusted", tld = "dev") {
  const teamId = await createTeam(db, slug);
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: `${slug}.${tld}`,
      region: "us-east-1",
      status: "verified",
      verifiedAt: new Date(),
      registeredAt: new Date(Date.now() - 900 * DAY),
    })
    .returning({ id: schema.domains.id });
  await db.insert(schema.teamMonitor).values({
    teamId,
    sentTotal: tier === "new" ? 1 : tier === "trusted" ? 60_000 : 20_000,
    firstSendAt: new Date(Date.now() - (tier === "new" ? 60_000 : 200 * DAY)),
  });
  return { teamId, domainId: domain?.id ?? "", slug, domain: `${slug}.${tld}` };
}

async function email(
  t: { teamId: string; domainId: string; domain: string },
  href: string,
  to = ["r@example.org"],
  extra = "",
) {
  const id = randomUUID();
  const body = await encryptEmailBody(
    { html: `<p>Hello <a href="${href}">open</a></p>${extra}`, text: null },
    keyring,
    { teamId: t.teamId, rowId: id },
  );
  await db.insert(schema.emails).values({
    id,
    teamId: t.teamId,
    domainId: t.domainId,
    from: `Team <hi@${t.domain}>`,
    to,
    subject: "Hello",
    bodyCiphertext: body.ciphertext,
    bodyIv: body.iv,
    bodyWrappedDek: body.wrappedDek,
    bodyKeyVersion: body.keyVersion,
  });
  return id;
}

const sampleOf = async (emailId: string) =>
  (
    await db
      .select()
      .from(schema.monitorSamples)
      .where(eq(schema.monitorSamples.emailId, emailId))
      .orderBy(desc(schema.monitorSamples.createdAt))
  )[0];
const row = async (emailId: string) =>
  (await db.select().from(schema.emails).where(eq(schema.emails.id, emailId)))[0];
const cleared = async (teamId: string) =>
  (
    await db
      .select({ domain: schema.teamDestinations.domain })
      .from(schema.teamDestinations)
      .where(eq(schema.teamDestinations.teamId, teamId))
  ).map((r) => r.domain);

const suspension = async (teamId: string) =>
  (await db.select().from(schema.teams).where(eq(schema.teams.id, teamId)))[0]?.suspensionReason ??
  null;

it("never screens mail that links only to the team's own domains", async () => {
  const t = await team("own-links", "established");
  const id = await email(t, `https://www.own-links.dev/login`);
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("sent");
  expect((await sampleOf(id))?.screening ?? false).toBe(false);
});

it("screens a new destination at every tier, clears it on a clean verdict, and lets later mail through", async () => {
  for (const tier of ["established", "trusted"] as const) {
    const t = await team(`clean-${tier}`, tier);
    const first = await email(t, "https://docs.partner-portal.com/start");
    expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("deferred");
    const sample = await sampleOf(first);
    expect(sample).toMatchObject({ kind: "destination", screening: true, status: "pending" });
    expect(await judge(sample?.id ?? "", verdict(12, false))).toBe("judged");
    expect(await sampleOf(first)).toMatchObject({ destinations: ["partner-portal.com"] });
    expect(await cleared(t.teamId)).toEqual(["partner-portal.com"]);
    expect(resent).toEqual([first]);
    expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("sent");

    const next = await email(t, "https://partner-portal.com/other");
    expect(await sendEmail(db, sendDeps, { emailId: next })).toBe("sent");
    resent = [];
  }
});

it("never clears a shortener: every mail through one is judged first", async () => {
  const t = await team("shortener", "established");
  const first = await email(t, "https://bit.ly/abc");
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("deferred");
  await judge((await sampleOf(first))?.id ?? "", verdict(5, false));
  expect(await cleared(t.teamId)).toEqual([]);
  const next = await email(t, "https://bit.ly/xyz");
  expect(await sendEmail(db, sendDeps, { emailId: next })).toBe("deferred");
});

it("parks a team past new's mail to a new destination on 90, counts each for the digest, and never holds the team", async () => {
  const t = await team("hijacked", "established");
  const first = await email(t, "https://secure-login-update.com/x");
  await sendEmail(db, sendDeps, { emailId: first });
  expect(await judge((await sampleOf(first))?.id ?? "", verdict(93))).toBe("judged");
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("parked");
  expect(await row(first)).toMatchObject({
    latestStatus: "queued_quota",
    parkReason: "destination",
  });
  const [team1] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(team1?.suspendedAt).toBeNull();
  expect(mails).toEqual([]);
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });

  const second = await email(t, "https://secure-login-update.com/y");
  await sendEmail(db, sendDeps, { emailId: second });
  await judge((await sampleOf(second))?.id ?? "", verdict(95));
  expect(await sendEmail(db, sendDeps, { emailId: second })).toBe("parked");
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 2 });
  expect(sesCalls).toEqual([]);

  // Released from the review list: sent unscreened, and the destination clears.
  expect(
    await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [first], holdLine: 80 }),
  ).toEqual({ parked: 1, queued: [] });
  expect(await cleared(t.teamId)).toEqual(["secure-login-update.com"]);
  const drained: string[] = [];
  await drainQuotaParked(db, {
    isCloud: true,
    enqueueSends: async (batch) => void drained.push(...batch.map((j) => j.emailId)),
  });
  expect(drained).toEqual([first]);
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("sent");
});

it("parks it on 80 only when the link domain is under 7 days old", async () => {
  const t = await team("young-link-past-new", "established");
  const aged = await email(t, "https://aged-lure.com/x");
  await sendEmail(db, sendDeps, { emailId: aged });
  await judge((await sampleOf(aged))?.id ?? "", verdict(84), false);
  expect(await sendEmail(db, sendDeps, { emailId: aged })).toBe("sent");

  const fresh = await email(t, "https://fresh-lure.com/x");
  await sendEmail(db, sendDeps, { emailId: fresh });
  await judge((await sampleOf(fresh))?.id ?? "", verdict(84), true);
  expect(await sampleOf(fresh)).toMatchObject({ linkYoung: true });
  expect(await sendEmail(db, sendDeps, { emailId: fresh })).toBe("parked");
  expect(await row(fresh)).toMatchObject({ parkReason: "destination" });
});

it("parks a new team's reset mail to its own name on an app platform instead of holding the team, and its release clears the name", async () => {
  const t = await team("platform-new", "new");
  const reset = await email(t, "https://abcdefghijklmnop.supabase.co/auth/v1/verify?token=x");
  await sendEmail(db, sendDeps, { emailId: reset });
  expect(await judge((await sampleOf(reset))?.id ?? "", credentialOnly(93))).toBe("judged");
  expect(await sampleOf(reset)).toMatchObject({
    score: 93,
    destinations: ["abcdefghijklmnop.supabase.co"],
    sparedHold: "score",
  });
  const [open] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(open?.suspendedAt).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: reset })).toBe("parked");
  expect(await row(reset)).toMatchObject({ parkReason: "destination" });
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });
  expect(sesCalls).toEqual([]);
  expect(
    await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [reset], holdLine: 80 }),
  ).toEqual({ parked: 1, queued: [] });
  expect(await cleared(t.teamId)).toEqual(["abcdefghijklmnop.supabase.co"]);
  const [vouched] = await db
    .select()
    .from(schema.teamDestinations)
    .where(eq(schema.teamDestinations.teamId, t.teamId));
  expect(vouched?.operatorClearedAt).not.toBeNull();
  // The next reset mail to the name an operator cleared is neither held, parked nor delayed.
  const again = await email(t, "https://abcdefghijklmnop.supabase.co/auth/v1/verify?token=z");
  await sendEmail(db, sendDeps, { emailId: again });
  expect(await judge((await sampleOf(again))?.id ?? "", credentialOnly(93))).toBe("judged");
  expect(await sampleOf(again)).toMatchObject({ sparedHold: "vouched" });
  const [still] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(still?.suspendedAt).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: again })).toBe("sent");
});

it("parks a new team's mail to a loopback address instead of holding the team, and never vouches the address", async () => {
  const t = await team("local-new", "new", "example");
  const out = await email(t, "http://app.localhost/verify?token=x");
  await sendEmail(db, sendDeps, { emailId: out });
  expect(await judge((await sampleOf(out))?.id ?? "", credentialOnly(90))).toBe("judged");
  expect(await sampleOf(out)).toMatchObject({
    destinations: ["app.localhost"],
    sparedHold: "score",
  });
  const [open] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(open?.suspendedAt).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: out })).toBe("parked");
  expect(
    await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [out], holdLine: 80 }),
  ).toEqual({ parked: 1, queued: [] });
  expect(await cleared(t.teamId)).toEqual([]);
  // A decoy local link can sit beside a lure the table never shows: the next one waits again.
  const again = await email(t, "http://app.localhost/verify?token=y");
  await sendEmail(db, sendDeps, { emailId: again });
  await judge((await sampleOf(again))?.id ?? "", credentialOnly(90));
  expect(await sampleOf(again)).toMatchObject({ sparedHold: "score" });
  expect(await sendEmail(db, sendDeps, { emailId: again })).toBe("parked");
});

it("parks a new team's reset test signed with its framework's name, every link local, instead of holding the team", async () => {
  const t = await team("framework-default", "new", "example");
  const id = await email(
    t,
    "http://localhost:5173/reset-password?token=x",
    undefined,
    "<p>Regards, Framework</p>",
  );
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", verdict(90));
  expect(await sampleOf(id)).toMatchObject({ destinations: ["localhost"], sparedHold: "score" });
  expect(await suspension(t.teamId)).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
  // The same claim beside a name a stranger can serve keeps the hold.
  const mixed = await team("framework-default-mixed", "new", "example");
  const lure = await email(
    mixed,
    "http://localhost:5173/reset-password?token=x",
    undefined,
    '<a href="https://abcdefghijklmnop.supabase.co/auth/v1/verify?token=y">verify</a>',
  );
  await sendEmail(db, sendDeps, { emailId: lure });
  await judge((await sampleOf(lure))?.id ?? "", verdict(90));
  expect(await sampleOf(lure)).toMatchObject({ sparedHold: null });
  expect(await suspension(mixed.teamId)).toBe("review");
});

it("still holds a new team whose brand lure hides a local link beside its own page, a call or a reply", async () => {
  const decoy = '<a href="http://localhost:3000/u">.</a>';
  const cases: [string, string, string, string[] | null][] = [
    ["decoy-own", "https://decoy-own.example/keep", decoy, null],
    ["decoy-call", "http://localhost:3000/keep", '<a href="tel:+5511900000000">ligue</a>', null],
    ["decoy-reply", "http://localhost:3000/keep", "", ["suporte@decoy-reply.example"]],
  ];
  for (const [slug, href, extra, replyTo] of cases) {
    const t = await team(slug, "new", "example");
    const id = await email(t, href, undefined, extra);
    if (replyTo) {
      await db.update(schema.emails).set({ replyTo }).where(eq(schema.emails.id, id));
    }
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", verdict(97));
    expect(await sampleOf(id), slug).toMatchObject({ sparedHold: null });
    expect(await suspension(t.teamId), slug).toBe("review");
  }
});

it("never screens a link to a loopback address as a new destination", async () => {
  const t = await team("local-settled", "established", "example");
  const id = await email(t, "http://localhost:3000/reset?token=x");
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("sent");
  expect((await sampleOf(id))?.screening ?? false).toBe(false);
  expect(await cleared(t.teamId)).toEqual([]);
});

it("parks a new team's billing reminder to its own app on a platform instead of holding the team", async () => {
  const t = await team("billing-app", "new", "example");
  const id = await email(t, "https://billing-app.workers.dev/app/subscription");
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", billingOnly);
  expect(await sampleOf(id)).toMatchObject({ sparedHold: "score" });
  const [open] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(open?.suspendedAt).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
});

it("still holds a new team whose billing reminder pastes a Pix code into its text", async () => {
  const t = await team("billing-pix", "new", "example");
  const id = await email(
    t,
    "https://billing-pix.workers.dev/app/subscription",
    undefined,
    `<p>Pix copia e cola:<br>${PIX}</p>`,
  );
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", billingOnly);
  expect(await sampleOf(id)).toMatchObject({ sparedHold: null });
  const [held] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(held?.suspensionReason).toBe("review");
});

it("parks a spared verdict's mail to the team's own people like any other", async () => {
  const t = await team("own-people", "new", "example");
  const userId = randomUUID();
  await db
    .insert(schema.user)
    .values({ id: userId, name: "Owner", email: "owner@own-people.example" });
  await db.insert(schema.teamMembers).values({ teamId: t.teamId, userId, role: "owner" });
  // The developer's own reset test, pointing at their machine.
  const own = await email(t, "http://localhost:3000/reset?token=x", ["owner@own-people.example"]);
  await sendEmail(db, sendDeps, { emailId: own });
  await judge((await sampleOf(own))?.id ?? "", credentialOnly(90));
  expect(await sampleOf(own)).toMatchObject({ sparedHold: "score" });
  const [open] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(open?.suspendedAt).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: own })).toBe("parked");
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });
});

it("parks the burst a spared verdict belongs to, as the hold would have", async () => {
  const t = await team("platform-burst", "new");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const id = await email(t, `https://burst.pages.dev/reset?token=${i}`);
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", credentialOnly(85));
    ids.push(id);
  }
  for (const [i, id] of ids.entries()) {
    expect(await sampleOf(id)).toMatchObject({ sparedHold: i === 4 ? "repeat" : "burst" });
    expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
  }
  const [open] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(open?.suspendedAt).toBeNull();
  expect(sesCalls).toEqual([]);
});

it("still holds a new team whose mail to a platform name claims a brand", async () => {
  const t = await team("platform-new-lure", "new");
  const lure = await email(t, "https://abcdefghijklmnop.supabase.co/auth/v1/verify?token=y");
  await sendEmail(db, sendDeps, { emailId: lure });
  await judge((await sampleOf(lure))?.id ?? "", verdict(93));
  expect(await sampleOf(lure)).toMatchObject({ sparedHold: null });
  const [held] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(held?.suspensionReason).toBe("review");
  expect(await sendEmail(db, sendDeps, { emailId: lure })).toBe("parked");
});

it("parks a team past new's mail to a platform name as any other on a credential-only verdict", async () => {
  const t = await team("platform-past-new", "established");
  const id = await email(t, "https://my-app.up.railway.app/reset?token=x");
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", credentialOnly(93));
  expect(await sampleOf(id)).toMatchObject({ sparedHold: null });
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
  expect(await row(id)).toMatchObject({ parkReason: "destination" });
});

/** A new team's broadcast fanned out: its skeleton sample once `answer` judged it. */
async function judgedBroadcast(
  t: { teamId: string; domain: string },
  values: { from: string; replyTo?: string[]; html: string },
  answer: AbuseJudge,
) {
  await db.insert(schema.contacts).values([{ teamId: t.teamId, email: "a@example.com" }]);
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({
      teamId: t.teamId,
      from: values.from,
      replyTo: values.replyTo ? JSON.stringify(values.replyTo) : null,
      subject: "news",
      html: values.html,
      status: "scheduled",
    })
    .returning({ id: schema.broadcasts.id });
  const broadcastDeps: BroadcastDeps = {
    keyring,
    unsubscribeSecretKey,
    unsubscribeBaseUrl: "https://app.millionsend.test",
    isCloud: false,
    enqueueEmailSends: async () => {},
    monitor,
    platformDomains: PLATFORM,
  };
  await sendBroadcast(db, broadcastDeps, { broadcastId: broadcast?.id ?? "" });
  const [skeleton] = await db
    .select()
    .from(schema.monitorSamples)
    .where(
      and(
        eq(schema.monitorSamples.broadcastId, broadcast?.id ?? ""),
        eq(schema.monitorSamples.kind, "broadcast_skeleton"),
      ),
    );
  expect(await judge(skeleton?.id ?? "", answer)).toBe("judged");
  return (
    await db
      .select()
      .from(schema.monitorSamples)
      .where(eq(schema.monitorSamples.id, skeleton?.id ?? ""))
  )[0];
}

it("spares no broadcast: a new team's broadcast linking to a platform name is held on a credential-only verdict", async () => {
  const t = await team("platform-bcast", "new");
  const judged = await judgedBroadcast(
    t,
    { from: `B <hi@${t.domain}>`, html: '<p><a href="https://x.pages.dev/reset">Reset</a></p>' },
    credentialOnly(94),
  );
  expect(judged).toMatchObject({ sparedHold: null });
  expect(await suspension(t.teamId)).toBe("review");
});

it("holds a new team on one phishing verdict from 80 linking to a young domain", async () => {
  const t = await team("young-link-new", "new");
  const id = await email(t, "https://fresh-lure-two.com/x");
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", verdict(83), true);
  const [held] = await db.select().from(schema.teams).where(eq(schema.teams.id, t.teamId));
  expect(held?.suspensionReason).toBe("review");
  expect(mails.find((m) => m.kind === "monitor.team_held")?.text).toContain(
    "on mail linking to a new destination registered under 7 days ago",
  );
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
});

it("judges a broadcast copy whose contact fields add a destination its HTML lacks", async () => {
  const t = await team("bcast-inject", "established");
  await db.insert(schema.contacts).values([
    {
      teamId: t.teamId,
      email: "a@example.com",
      properties: { link: "https://bcast-inject.dev/x" },
    },
    {
      teamId: t.teamId,
      email: "b@example.com",
      properties: { link: "https://injected-lure.com/x" },
    },
  ]);
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({
      teamId: t.teamId,
      from: "B <hi@bcast-inject.dev>",
      subject: "news",
      html: '<p><a href="{{{link}}}">Open</a></p>',
      status: "scheduled",
    })
    .returning({ id: schema.broadcasts.id });
  const broadcastDeps: BroadcastDeps = {
    keyring,
    unsubscribeSecretKey,
    unsubscribeBaseUrl: "https://app.millionsend.test",
    isCloud: false,
    enqueueEmailSends: async () => {},
    monitor,
    platformDomains: PLATFORM,
  };
  expect(await sendBroadcast(db, broadcastDeps, { broadcastId: broadcast?.id ?? "" })).toBe("sent");
  const copies = await db
    .select({ id: schema.emails.id, to: schema.emails.to })
    .from(schema.emails)
    .where(eq(schema.emails.broadcastId, broadcast?.id ?? ""))
    .orderBy(asc(schema.emails.createdAt));
  const outcome = new Map<string, string>();
  for (const copy of copies) {
    outcome.set(copy.to[0] ?? "", await sendEmail(db, sendDeps, { emailId: copy.id }));
  }
  expect(Object.fromEntries(outcome)).toEqual({
    "a@example.com": "sent",
    "b@example.com": "deferred",
  });
});

it("holds a team past new's broadcast for a new destination in its HTML, and parks it on 90", async () => {
  const t = await team("bcast-html", "established");
  await db.insert(schema.contacts).values([
    { teamId: t.teamId, email: "a@example.com" },
    { teamId: t.teamId, email: "b@example.com" },
  ]);
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({
      teamId: t.teamId,
      from: "B <hi@bcast-html.dev>",
      subject: "news",
      html: '<p><a href="https://html-lure.com/x">Open</a></p>',
      status: "scheduled",
    })
    .returning({ id: schema.broadcasts.id });
  const broadcastId = broadcast?.id ?? "";
  const broadcastDeps: BroadcastDeps = {
    keyring,
    unsubscribeSecretKey,
    unsubscribeBaseUrl: "https://app.millionsend.test",
    isCloud: false,
    enqueueEmailSends: async () => {},
    monitor,
    platformDomains: PLATFORM,
  };
  expect(await sendBroadcast(db, broadcastDeps, { broadcastId })).toBe("deferred");
  const [skeleton] = await db
    .select()
    .from(schema.monitorSamples)
    .where(eq(schema.monitorSamples.broadcastId, broadcastId));
  expect(skeleton).toMatchObject({ kind: "broadcast_skeleton", screening: true });
  expect(await judge(skeleton?.id ?? "", verdict(94))).toBe("judged");
  expect(fanOuts).toEqual([broadcastId]);
  expect(await sendBroadcast(db, broadcastDeps, { broadcastId })).toBe("sent");
  const copies = await db
    .select()
    .from(schema.emails)
    .where(eq(schema.emails.broadcastId, broadcastId));
  expect(copies.map((c) => [c.latestStatus, c.parkReason])).toEqual([
    ["queued_quota", "destination"],
    ["queued_quota", "destination"],
  ]);
});

it("lists a new destination first in the judge's link table, past thirty links to the team's own site", async () => {
  const t = await team("novel-first", "established");
  const id = randomUUID();
  const own = Array.from(
    { length: 30 },
    (_, i) => `<a href="https://novel-first.dev/p${i}">page ${i}</a>`,
  ).join("");
  const body = await encryptEmailBody(
    { html: `<p>${own}<a href="https://lure-at-the-end.com/x">claim</a></p>`, text: null },
    keyring,
    { teamId: t.teamId, rowId: id },
  );
  await db.insert(schema.emails).values({
    id,
    teamId: t.teamId,
    domainId: t.domainId,
    from: "Team <hi@novel-first.dev>",
    to: ["r@example.org"],
    subject: "Hello",
    bodyCiphertext: body.ciphertext,
    bodyIv: body.iv,
    bodyWrappedDek: body.wrappedDek,
    bodyKeyVersion: body.keyVersion,
  });
  expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("deferred");
  const blocks: string[] = [];
  const seeing: AbuseJudge = {
    ...verdict(10, false),
    judge: async (block, opts) => {
      blocks.push(block);
      return verdict(10, false).judge(block, opts);
    },
  };
  await judge((await sampleOf(id))?.id ?? "", seeing);
  const rows = (blocks[0] ?? "")
    .split("\n")
    .filter((line) => line.startsWith("  ") && line.includes(" -> "));
  expect(rows[0]).toContain("-> lure-at-the-end.com");
});

/** The judge's read of a platform's order notice for a client business: that business's brand, nothing asked. */
const clientBrand = (score: number, reasons = ["impersonation"]): AbuseJudge => ({
  provider: "typesafe",
  model: "fake-model",
  judge: async () => ({
    score,
    verdict: "abuse" as const,
    categories: ["brand_impersonation"],
    reasons,
    impersonatedBrand: null,
    language: "pt-BR",
  }),
});

const CLIENT_SITE = "acme-tiles.example";
const clientHtml = (site: string) =>
  `<p>Oi Fulano, seu pedido 12345 foi confirmado e já está em separação. Você recebe outro aviso quando ele sair para entrega.</p><p><a href="https://${site}/pedidos/12345">Ver meu pedido</a></p>`;

/** A store platform's order notice for one client: From the client's name, replying to and linking its site. */
async function clientNotice(
  t: { teamId: string; domainId: string; domain: string },
  o: { name?: string; site?: string; replyTo?: string[]; extra?: string } = {},
) {
  const site = o.site ?? CLIENT_SITE;
  const id = randomUUID();
  const body = await encryptEmailBody(
    { html: `${clientHtml(site)}${o.extra ?? ""}`, text: null },
    keyring,
    { teamId: t.teamId, rowId: id },
  );
  await db.insert(schema.emails).values({
    id,
    teamId: t.teamId,
    domainId: t.domainId,
    from: `"${o.name ?? "Acme Tiles"}" <orders@${t.domain}>`,
    replyTo: o.replyTo ?? [`contato@${site}`],
    to: ["r@example.org"],
    subject: "Pedido 12345 confirmado",
    bodyCiphertext: body.ciphertext,
    bodyIv: body.iv,
    bodyWrappedDek: body.wrappedDek,
    bodyKeyVersion: body.keyVersion,
  });
  return id;
}

it("parks a new team's notice for a client business instead of holding it, and its release vouches for the client's name on that site", async () => {
  const t = await team("store-platform", "new", "example");
  const first = await clientNotice(t);
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("deferred");
  expect(await judge((await sampleOf(first))?.id ?? "", clientBrand(93))).toBe("judged");
  expect(await sampleOf(first)).toMatchObject({
    destinations: [CLIENT_SITE],
    sparedHold: "score",
  });
  expect(await suspension(t.teamId)).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("parked");
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });
  expect(sesCalls).toEqual([]);
  await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [first], holdLine: 80 });
  expect(await cleared(t.teamId)).toEqual([CLIENT_SITE]);

  // The next notice under the client's name is neither held, parked, delayed nor a revocation.
  const next = await clientNotice(t);
  expect(await sendEmail(db, sendDeps, { emailId: next })).toBe("deferred");
  await judge((await sampleOf(next))?.id ?? "", clientBrand(93));
  expect(await sampleOf(next)).toMatchObject({ sparedHold: "vouched" });
  expect(await sendEmail(db, sendDeps, { emailId: next })).toBe("sent");
  expect(await suspension(t.teamId)).toBeNull();
  expect(await digestCounts(db, t.teamId)).toEqual({ destination_parked: 1 });

  // Another brand's name on the released site is no client notice: the hold stands.
  const other = await clientNotice(t, { name: "Banco Exemplo" });
  await sendEmail(db, sendDeps, { emailId: other });
  await judge((await sampleOf(other))?.id ?? "", clientBrand(93));
  expect(await sampleOf(other)).toMatchObject({ sparedHold: null });
  expect(await suspension(t.teamId)).toBe("review");
  expect(sesCalls).toEqual([next]);
});

it("dates a client's site a clean verdict already cleared: parked on a known date past young, held on none", async () => {
  for (const [aged, spared] of [
    [true, "score"],
    [false, null],
    [null, null],
  ] as const) {
    const t = await team(`store-cleared-${aged}`, "new", "example");
    const first = await clientNotice(t);
    await sendEmail(db, sendDeps, { emailId: first });
    await judge((await sampleOf(first))?.id ?? "", verdict(12, false));
    expect(await cleared(t.teamId)).toEqual([CLIENT_SITE]);
    const next = await clientNotice(t);
    await sendEmail(db, sendDeps, { emailId: next });
    await judge((await sampleOf(next))?.id ?? "", clientBrand(93), null, aged);
    expect(await sampleOf(next), `${aged}`).toMatchObject({ sparedHold: spared });
    expect(await suspension(t.teamId), `${aged}`).toBe(spared ? null : "review");
  }
});

it("still holds a new team whose client notice asks for anything, pays by Pix, links a young or undated site, or strays from the site", async () => {
  const cases: [
    string,
    AbuseJudge,
    boolean | null,
    boolean | null,
    Parameters<typeof clientNotice>[1],
  ][] = [
    ["client-ask", clientBrand(93, ["impersonation", "harvests_secrets"]), false, true, {}],
    ["client-young", clientBrand(93), true, false, {}],
    ["client-age-unknown", clientBrand(93), null, null, {}],
    ["client-no-date", clientBrand(93), false, false, {}],
    ["client-pix", clientBrand(93), false, true, { extra: `<p>Pix copia e cola: ${PIX}</p>` }],
    ["client-reply-gmail", clientBrand(93), false, true, { replyTo: ["vendas@gmail.com"] }],
    ["client-no-reply", clientBrand(93), false, true, { replyTo: [] }],
    [
      "client-listed",
      clientBrand(93),
      false,
      true,
      { name: "Nubank Brasil", site: "nubank-brasil.example" },
    ],
    [
      "client-mailto",
      clientBrand(93),
      false,
      true,
      { extra: '<a href="&#1;mailto:pagamentos@lure.example">fale conosco</a>' },
    ],
  ];
  for (const [slug, answer, linkYoung, linkAged, o] of cases) {
    const t = await team(slug, "new", "example");
    const id = await clientNotice(t, o);
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", answer, linkYoung, linkAged);
    expect(await sampleOf(id), slug).toMatchObject({ sparedHold: null });
    expect(await suspension(t.teamId), slug).toBe("review");
  }
});

it("still holds a new team whose client notice comes from a sending domain under 7 days old", async () => {
  const t = await team("client-young-sender", "new", "example");
  await db
    .update(schema.domains)
    .set({ registeredAt: new Date(Date.now() - 2 * DAY) })
    .where(eq(schema.domains.id, t.domainId));
  const id = await clientNotice(t);
  await sendEmail(db, sendDeps, { emailId: id });
  await judge((await sampleOf(id))?.id ?? "", clientBrand(93));
  expect(await sampleOf(id)).toMatchObject({ sparedHold: null });
  expect(await suspension(t.teamId)).toBe("review");
});

it("spares no broadcast: a new team's broadcast for a client business is held", async () => {
  const t = await team("client-bcast", "new", "example");
  const judged = await judgedBroadcast(
    t,
    {
      from: `"Acme Tiles" <hi@${t.domain}>`,
      replyTo: [`contato@${CLIENT_SITE}`],
      html: clientHtml(CLIENT_SITE),
    },
    clientBrand(93),
  );
  expect(judged).toMatchObject({ sparedHold: null });
  expect(await suspension(t.teamId)).toBe("review");
});

it("lets a vouched client's notice judged after sending through, and holds a new team on one no release vouched", async () => {
  for (const operator of [true, false]) {
    const t = await team(`store-ramp-${operator}`, "new", "example");
    // Past the first window, inside the ramp; the client's site cleared a day ago.
    await db
      .update(schema.teamMonitor)
      .set({ sentTotal: 2_000, firstSendAt: new Date(Date.now() - 4 * DAY) })
      .where(eq(schema.teamMonitor.teamId, t.teamId));
    const at = new Date(Date.now() - DAY);
    await db.insert(schema.teamDestinations).values({
      teamId: t.teamId,
      domain: CLIENT_SITE,
      clearedAt: at,
      operatorClearedAt: operator ? at : null,
    });
    const id = await clientNotice(t);
    expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("sent");
    const sample = await sampleOf(id);
    expect(sample).toMatchObject({ screening: false, status: "pending" });
    await judge(sample?.id ?? "", clientBrand(93));
    expect(await sampleOf(id)).toMatchObject({ sparedHold: operator ? "vouched" : null });
    expect(await suspension(t.teamId)).toBe(operator ? null : "review");
    const [site] = await db
      .select()
      .from(schema.teamDestinations)
      .where(eq(schema.teamDestinations.teamId, t.teamId));
    expect(site?.revokedAt === null).toBe(operator);
  }
});

it("counts a vouched client's notices toward no repeat hold", async () => {
  const t = await team("store-repeat", "new", "example");
  const at = new Date(Date.now() - DAY);
  await db.insert(schema.teamDestinations).values({
    teamId: t.teamId,
    domain: CLIENT_SITE,
    clearedAt: at,
    operatorClearedAt: at,
  });
  for (let i = 0; i < 4; i++) {
    const id = await clientNotice(t);
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", clientBrand(85));
    expect(await sampleOf(id)).toMatchObject({ sparedHold: "vouched" });
  }
  const lure = await email(t, "https://other-site.example/login");
  await sendEmail(db, sendDeps, { emailId: lure });
  await judge((await sampleOf(lure))?.id ?? "", verdict(85));
  expect(await suspension(t.teamId)).toBeNull();
});

const TRACKER = "parcel-tracker.example";
const tracking = (site = TRACKER) => `<p><a href="https://${site}/r/AB123">Rastrear</a></p>`;

it("parks a client's notice that also links a carrier, and its release vouches for both names", async () => {
  const t = await team("store-tracking", "new", "example");
  const first = await clientNotice(t, { extra: tracking() });
  await sendEmail(db, sendDeps, { emailId: first });
  await judge((await sampleOf(first))?.id ?? "", clientBrand(93));
  expect(await sampleOf(first)).toMatchObject({
    destinations: [CLIENT_SITE, TRACKER],
    sparedHold: "score",
  });
  expect(await suspension(t.teamId)).toBeNull();
  expect(await sendEmail(db, sendDeps, { emailId: first })).toBe("parked");
  await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [first], holdLine: 80 });
  expect((await cleared(t.teamId)).sort()).toEqual([CLIENT_SITE, TRACKER]);
  const next = await clientNotice(t, { extra: tracking() });
  await sendEmail(db, sendDeps, { emailId: next });
  await judge((await sampleOf(next))?.id ?? "", clientBrand(93));
  expect(await sampleOf(next)).toMatchObject({ sparedHold: "vouched" });
  expect(await sendEmail(db, sendDeps, { emailId: next })).toBe("sent");
  // A listed brand's name beside the site is no carrier the shape takes: the hold stands.
  const listed = await clientNotice(t, { extra: tracking("correios.example") });
  await sendEmail(db, sendDeps, { emailId: listed });
  await judge((await sampleOf(listed))?.id ?? "", clientBrand(93));
  expect(await sampleOf(listed)).toMatchObject({ sparedHold: null });
  expect(await suspension(t.teamId)).toBe("review");
});

it("keeps a released client site's clearance when its notice links a new carrier, and takes it back on a sure brand lure", async () => {
  const sureLure: AbuseJudge = {
    ...verdict(96),
    judge: async () => ({
      score: 96,
      verdict: "abuse",
      categories: ["brand_impersonation", "phishing_credentials"],
      reasons: ["impersonation", "harvests_secrets"],
      impersonatedBrand: null,
      language: "pt-BR",
    }),
  };
  const cases: [AbuseJudge, boolean][] = [
    [clientBrand(85), true],
    [verdict(92), true],
    [sureLure, false],
  ];
  for (const [i, [answer, kept]] of cases.entries()) {
    const t = await team(`store-carrier-${i}`, "new", "example");
    const first = await clientNotice(t);
    await sendEmail(db, sendDeps, { emailId: first });
    await judge((await sampleOf(first))?.id ?? "", clientBrand(93));
    await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [first], holdLine: 80 });
    const shipped = await clientNotice(t, { extra: tracking() });
    await sendEmail(db, sendDeps, { emailId: shipped });
    await judge((await sampleOf(shipped))?.id ?? "", answer);
    expect(await sampleOf(shipped), `${i}`).toMatchObject({ sparedHold: null });
    const [site] = await db
      .select()
      .from(schema.teamDestinations)
      .where(
        and(
          eq(schema.teamDestinations.teamId, t.teamId),
          eq(schema.teamDestinations.domain, CLIENT_SITE),
        ),
      );
    expect(site?.revokedAt === null, `${i}`).toBe(kept);
    // A lure from 90 holds a new team on its own.
    expect(await suspension(t.teamId), `${i}`).toBe(i === 0 ? null : "review");
  }
});

it("keeps a released carrier and the client's site when a new carrier joins them", async () => {
  const t = await team("store-two-carriers", "new", "example");
  const first = await clientNotice(t, { extra: tracking() });
  await sendEmail(db, sendDeps, { emailId: first });
  await judge((await sampleOf(first))?.id ?? "", clientBrand(93));
  await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: [first], holdLine: 80 });
  const next = await clientNotice(t, {
    extra: `${tracking()}${tracking("second-carrier.example")}`,
  });
  await sendEmail(db, sendDeps, { emailId: next });
  await judge((await sampleOf(next))?.id ?? "", clientBrand(92));
  const rows = await db
    .select({
      domain: schema.teamDestinations.domain,
      revokedAt: schema.teamDestinations.revokedAt,
    })
    .from(schema.teamDestinations)
    .where(eq(schema.teamDestinations.teamId, t.teamId));
  expect(rows.find((r) => r.domain === CLIENT_SITE)?.revokedAt).toBeNull();
  expect(rows.find((r) => r.domain === TRACKER)?.revokedAt).toBeNull();
});

it("counts released spares again on the verdict that takes their site's release back", async () => {
  const t = await team("store-spares-revoked", "new", "example");
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = await clientNotice(t);
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", clientBrand(93));
    expect(await sampleOf(id)).toMatchObject({ sparedHold: "score" });
    ids.push(id);
  }
  await releaseWaitingEmails(db, { teamId: t.teamId, emailIds: ids, holdLine: 80 });
  const lure = await email(t, `https://${CLIENT_SITE}/login`);
  await sendEmail(db, sendDeps, { emailId: lure });
  await judge((await sampleOf(lure))?.id ?? "", verdict(92));
  expect(await suspension(t.teamId)).toBe("review");
  expect(await sendEmail(db, sendDeps, { emailId: lure })).toBe("parked");
});

it("spares a new team the repeat hold its client's notices with a carrier link meet, and parks them", async () => {
  const t = await team("store-carrier-repeat", "new", "example");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const id = await clientNotice(t, { extra: tracking() });
    await sendEmail(db, sendDeps, { emailId: id });
    await judge((await sampleOf(id))?.id ?? "", clientBrand(85));
    ids.push(id);
  }
  expect(await sampleOf(ids[4] ?? "")).toMatchObject({ sparedHold: "repeat" });
  expect(await suspension(t.teamId)).toBeNull();
  for (const id of ids) expect(await sendEmail(db, sendDeps, { emailId: id })).toBe("parked");
  expect(sesCalls).toEqual([]);
});
