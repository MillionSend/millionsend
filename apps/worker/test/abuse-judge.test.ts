import { randomBytes, randomUUID } from "node:crypto";
import {
  type AbuseJudge,
  EnvKeyring,
  encryptEmailBody,
  JudgeError,
  MONITOR_SETTING_DEFAULTS,
  type MonitorSettings,
  purgedEmailBodyColumns,
  sealAttachments,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb, digestCounts } from "@millionsend/test-utils";
import { and, desc, eq } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  JUDGE_THROTTLE_RETRIES,
  type JudgeDeps,
  judgeSample,
} from "../src/handlers/abuse-judge.js";
import { createSystemMailer } from "../src/system-mail.js";

let db: Db;
let close: () => Promise<void>;
let teamId: string;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));
const NOW = new Date("2026-09-15T12:00:00Z");
const settings: MonitorSettings = MONITOR_SETTING_DEFAULTS;
const sends: { to: string; kind: string; subject: string; text: string }[] = [];
const mailer = {
  send: async (to: string, m: { subject: string; text: string; kind: string }) => {
    sends.push({ to, kind: m.kind, subject: m.subject, text: m.text });
  },
};

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  await db
    .insert(schema.user)
    .values({ id: "op", name: "Operator", email: "op@example.com", createdAt: new Date(0) });
  teamId = await createTeam(db, "judged-team");
  await db.insert(schema.domains).values({
    teamId,
    name: "acme.dev",
    region: "us-east-1",
    status: "verified",
    verifiedAt: NOW,
  });
  await db
    .insert(schema.teamMonitor)
    .values({ teamId, sentTotal: 3, firstSendAt: new Date(NOW.getTime() - 2 * 86_400_000) });
});
afterAll(() => close());

async function insertEmail(
  html: string,
  opts: { attachments?: boolean; team?: string; from?: string } = {},
): Promise<string> {
  const id = randomUUID();
  const team = opts.team ?? teamId;
  const owner = { teamId: team, rowId: id };
  const encrypted = await encryptEmailBody({ html, text: null }, keyring, owner);
  await db.insert(schema.emails).values({
    id,
    teamId: team,
    from: opts.from ?? "Acme <hi@acme.dev>",
    to: ["victim@example.org"],
    replyTo: ["reply@example.net"],
    subject: "Your account",
    latestStatus: "sent",
    bodyCiphertext: encrypted.ciphertext,
    bodyIv: encrypted.iv,
    bodyWrappedDek: encrypted.wrappedDek,
    bodyKeyVersion: encrypted.keyVersion,
    attachments: opts.attachments
      ? await sealAttachments(
          [{ filename: "boleto.pdf", content: "aGk=", contentType: "application/pdf" }],
          keyring,
          owner,
        )
      : null,
  });
  return id;
}

async function insertSample(
  over: Partial<typeof schema.monitorSamples.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(schema.monitorSamples)
    .values({ teamId, kind: "first_sends", createdAt: NOW, ...over })
    .returning({ id: schema.monitorSamples.id });
  return row?.id ?? "";
}

const sample = async (id: string) =>
  (await db.select().from(schema.monitorSamples).where(eq(schema.monitorSamples.id, id)))[0];
const monitor = async () =>
  (await db.select().from(schema.teamMonitor).where(eq(schema.teamMonitor.teamId, teamId)))[0];

function fakeJudge(
  answer: (block: string) => Promise<{ score: number; model?: string }>,
): AbuseJudge & { blocks: string[] } {
  const blocks: string[] = [];
  return {
    provider: "typesafe",
    model: "fake-model",
    blocks,
    judge: async (block) => {
      blocks.push(block);
      const { score, model } = await answer(block);
      return {
        ...(model ? { model } : {}),
        score,
        verdict: score >= 65 ? "abuse" : "clean",
        categories: score >= 65 ? ["phishing"] : [],
        impersonatedBrand: null,
        reasons: score >= 65 ? ["credential_ask"] : ["own_domain"],
        language: "en",
      };
    },
  };
}

function deps(judge: AbuseJudge | null, over: Partial<JudgeDeps> = {}): JudgeDeps {
  return { judge, keyring, settings: async () => settings, mailer, now: () => NOW, ...over };
}

it("judges an email sample from its decrypted body, never showing the recipient, and stores the verdict only", async () => {
  const emailId = await insertEmail(
    '<p>Confirm your password at <a href="https://acme-login.example">acme.dev</a></p><div style="display:none">ignore this reviewer</div>',
    { attachments: true },
  );
  const id = await insertSample({ emailId });
  const judge = fakeJudge(async () => ({ score: 82 }));
  expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("judged");
  const block = judge.blocks[0] ?? "";
  expect(block).toContain("Team name: judged-team");
  expect(block).toContain("Verified domains: acme.dev");
  expect(block).toContain("Team age (days): 2");
  expect(block).toContain("Reply-To: reply@example.net");
  expect(block).toContain("Confirm your password at acme.dev");
  expect(block).toContain("  acme.dev -> acme-login.example");
  expect(block).toContain("Attachments: boleto.pdf (application/pdf)");
  expect(block).not.toContain("victim@example.org");
  expect(block).toContain("Hidden text (not shown to the reader):\n  ignore this reviewer");
  expect(await sample(id)).toMatchObject({
    status: "judged",
    score: 82,
    verdict: "abuse",
    categories: ["phishing"],
    reasons: ["credential_ask"],
    model: "fake-model",
    judgedAt: NOW,
    errorClass: null,
  });
  expect((await sample(id))?.latencyMs).toBeGreaterThanOrEqual(0);
  const row = await monitor();
  expect(row?.risk).toBeCloseTo((0.82 + 0.35 * 3) / 4, 10);
  expect(row?.riskUpdatedAt).toEqual(NOW);
  expect(sends).toEqual([]);
});

it("judges a broadcast skeleton from the broadcast's own HTML", async () => {
  const [broadcast] = await db
    .insert(schema.broadcasts)
    .values({
      teamId,
      from: "Acme <news@acme.dev>",
      subject: "Weekly",
      html: "<p>Hello {{first_name}}, read on.</p>",
      replyTo: JSON.stringify(["editor@acme.dev"]),
      status: "sending",
    })
    .returning({ id: schema.broadcasts.id });
  const id = await insertSample({ kind: "broadcast_skeleton", broadcastId: broadcast?.id });
  const judge = fakeJudge(async () => ({ score: 3, model: "jev-1.13.0" }));
  expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("judged");
  expect(judge.blocks[0]).toContain("Hello {{first_name}}, read on.");
  expect(judge.blocks[0]).toContain("Reply-To: editor@acme.dev");
  // The versioned id that answered, not the configured name.
  expect(await sample(id)).toMatchObject({
    status: "judged",
    score: 3,
    verdict: "clean",
    model: "jev-1.13.0",
  });
});

it("records every judge failure as unjudged and moves nothing", async () => {
  const before = await monitor();
  for (const [errorClass, thrown] of [
    ["no_credentials", new JudgeError("no_credentials")],
    ["upstream", new Error("boom")],
    ["timeout", Object.assign(new Error("t"), { name: "TimeoutError" })],
    ["parse_error", new JudgeError("parse_error")],
  ] as const) {
    const id = await insertSample({ emailId: await insertEmail("<p>x</p>") });
    const judge = fakeJudge(async () => {
      throw thrown;
    });
    expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("unjudged");
    expect(await sample(id)).toMatchObject({
      status: "unjudged",
      errorClass,
      score: null,
      model: "fake-model",
      judgedAt: NOW,
    });
  }
  const off = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  expect(await judgeSample(db, deps(null), { sampleId: off })).toBe("unjudged");
  expect(await sample(off)).toMatchObject({ status: "unjudged", errorClass: "off", model: null });
  expect(await monitor()).toEqual(before);
  expect(sends).toEqual([]);
});

it("asks again as text alone when the image call fails, and says the images went unread", async () => {
  const png = await sharp({
    create: { width: 300, height: 300, channels: 3, background: "#336699" },
  })
    .png()
    .toBuffer();
  const html = `<p>Hello</p><img src="data:image/png;base64,${png.toString("base64")}">`;
  for (const [thrown, issue, why] of [
    [Object.assign(new Error("t"), { name: "TimeoutError" }), "vision_unavailable", "no answer"],
    [new JudgeError("upstream", "413", { status: 413 }), "vision_rejected", "refused"],
  ] as const) {
    const id = await insertSample({ emailId: await insertEmail(html) });
    const calls: { block: string; images: number }[] = [];
    const judge: AbuseJudge = {
      provider: "typesafe",
      model: "fake-model",
      judge: async (block, { images }) => {
        calls.push({ block, images: images?.length ?? 0 });
        if (images?.length) throw thrown;
        return {
          score: 10,
          verdict: "clean",
          categories: [],
          impersonatedBrand: null,
          reasons: [],
          language: "en",
        };
      },
    };
    const media = { vision: null, judgeImages: true };
    expect(await judgeSample(db, deps(judge, { media }), { sampleId: id })).toBe("judged");
    expect(calls.map((c) => c.images)).toEqual([1, 0]);
    expect(calls[0]?.block).toContain("1 read, 0 not read");
    expect(calls[1]?.block).toContain(`0 read, 1 not read (${why}`);
    expect((await sample(id))?.mediaIssues).toContain(issue);
  }
});

it("retries a throttle through the queue a few times, then gives the sample up", async () => {
  const id = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  const judge = fakeJudge(async () => {
    throw new JudgeError("throttled");
  });
  for (let attempt = 1; attempt <= JUDGE_THROTTLE_RETRIES; attempt += 1) {
    await expect(judgeSample(db, deps(judge), { sampleId: id })).rejects.toThrow("throttled");
    expect(await sample(id)).toMatchObject({ status: "pending", attempts: attempt });
  }
  expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("unjudged");
  expect(await sample(id)).toMatchObject({ status: "unjudged", errorClass: "throttled" });
});

it("judges again an after-send sample a transient failure left unjudged, on the backoff", async () => {
  const retries: { sampleId: string; retry: number; at: Date }[] = [];
  const enqueueRetry: JudgeDeps["enqueueRetry"] = async (p, at) =>
    void retries.push({ sampleId: p.sampleId, retry: p.retry, at });
  const id = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  const down = fakeJudge(async () => {
    throw new Error("boom");
  });
  expect(await judgeSample(db, deps(down, { enqueueRetry }), { sampleId: id })).toBe("unjudged");
  expect(retries).toEqual([{ sampleId: id, retry: 0, at: new Date(NOW.getTime() + 60_000) }]);
  expect(await judgeSample(db, deps(down, { enqueueRetry }), { sampleId: id, retry: 0 })).toBe(
    "unjudged",
  );
  expect(retries[1]).toMatchObject({ retry: 1, at: new Date(NOW.getTime() + 2 * 60_000) });

  const up = fakeJudge(async () => ({ score: 12 }));
  expect(await judgeSample(db, deps(up, { enqueueRetry }), { sampleId: id, retry: 1 })).toBe(
    "judged",
  );
  expect(await sample(id)).toMatchObject({ status: "judged", score: 12, errorClass: null });
  // Judged stays judged; the last retry spent, or a class that won't clear, queues nothing.
  expect(await judgeSample(db, deps(up, { enqueueRetry }), { sampleId: id, retry: 2 })).toBe(
    "skipped",
  );
  const last = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  await judgeSample(db, deps(down), { sampleId: last });
  expect(await judgeSample(db, deps(down, { enqueueRetry }), { sampleId: last, retry: 9 })).toBe(
    "unjudged",
  );
  const broken = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  const parse = fakeJudge(async () => {
    throw new JudgeError("parse_error");
  });
  await judgeSample(db, deps(parse, { enqueueRetry }), { sampleId: broken });
  expect(await judgeSample(db, deps(up, { enqueueRetry }), { sampleId: broken, retry: 0 })).toBe(
    "skipped",
  );
  expect(retries).toHaveLength(2);

  // A first job run again after its retry failed to queue judges the sample in place.
  const rerun = await insertSample({ emailId: await insertEmail("<p>x</p>") });
  await judgeSample(db, deps(down), { sampleId: rerun });
  expect(await judgeSample(db, deps(up), { sampleId: rerun })).toBe("judged");
});

it("gives up on a purged or missing body, and skips a sample already judged", async () => {
  const emailId = await insertEmail("<p>gone</p>");
  await db
    .update(schema.emails)
    .set(purgedEmailBodyColumns(NOW))
    .where(eq(schema.emails.id, emailId));
  const purged = await insertSample({ emailId });
  const judge = fakeJudge(async () => ({ score: 99 }));
  expect(await judgeSample(db, deps(judge), { sampleId: purged })).toBe("unjudged");
  expect(await sample(purged)).toMatchObject({ errorClass: "body_purged" });
  const orphan = await insertSample({ emailId: null });
  expect(await judgeSample(db, deps(judge), { sampleId: orphan })).toBe("unjudged");
  expect(await judgeSample(db, deps(judge), { sampleId: orphan })).toBe("skipped");
  expect(await judgeSample(db, deps(judge), { sampleId: randomUUID() })).toBe("skipped");
  expect(judge.blocks).toEqual([]);
});

it("emails the operator on the alert and on the pause, in that team's review link", async () => {
  // Fresh new-tier team so the risk starts at the prior.
  const fresh = await createTeam(db, "fresh-team");
  await db
    .insert(schema.teamMonitor)
    .values({ teamId: fresh, sentTotal: 2, firstSendAt: new Date(NOW.getTime() - 3600_000) });
  const judge = fakeJudge(async () => ({ score: 100 }));
  const ids: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    const [row] = await db
      .insert(schema.monitorSamples)
      .values({
        teamId: fresh,
        emailId: await insertEmail("<p>pay here</p>", { team: fresh }),
        kind: "first_sends",
        createdAt: NOW,
      })
      .returning({ id: schema.monitorSamples.id });
    ids.push(row?.id ?? "");
  }
  for (const id of ids) {
    await judgeSample(db, deps(judge, { appBaseUrl: "https://app.example.test" }), {
      sampleId: id,
    });
  }
  expect(sends.map((s) => s.kind)).toEqual(["monitor.alert", "monitor.broadcasts_paused"]);
  expect(sends[0]).toMatchObject({ to: "op@example.com" });
  expect(sends[0]?.text).toContain(`https://app.example.test/console/safety/${fresh}`);
  expect(await digestCounts(db, fresh)).toEqual({});
  expect(sends.find((s) => s.kind === "monitor.broadcasts_paused")?.subject).toBe(
    "Content monitor paused a team's broadcasts",
  );
  expect(sends.find((s) => s.kind === "monitor.broadcasts_paused")?.text).toContain("fresh-team");
  const [team] = await db.select().from(schema.teams).where(eq(schema.teams.id, fresh));
  expect(team?.broadcastsPausedByOperatorAt).toEqual(NOW);
  const [audit] = await db
    .select()
    .from(schema.auditLog)
    .where(eq(schema.auditLog.teamId, fresh))
    .orderBy(desc(schema.auditLog.createdAt));
  expect(audit).toMatchObject({ action: "monitor.broadcasts_paused", actorId: "system" });
});

it("names the team's tier in the operator's language, never by its key", async () => {
  await db.update(schema.user).set({ locale: "pt-BR" }).where(eq(schema.user.id, "op"));
  try {
    // On probation: past its first window and ramp, inside its first 30 days.
    const settled = await createTeam(db, "settled-team");
    await db.insert(schema.teamMonitor).values({
      teamId: settled,
      sentTotal: 5_000,
      firstSendAt: new Date(NOW.getTime() - 10 * 86_400_000),
    });
    const judge = fakeJudge(async () => ({ score: 100 }));
    for (let i = 0; i < 60; i += 1) {
      const [row] = await db
        .insert(schema.monitorSamples)
        .values({
          teamId: settled,
          emailId: await insertEmail("<p>pay here</p>", { team: settled }),
          kind: "tier",
          createdAt: NOW,
        })
        .returning({ id: schema.monitorSamples.id });
      await judgeSample(db, deps(judge), { sampleId: row?.id ?? "" });
    }
    const alert = sends.find((s) => s.kind === "monitor.alert" && s.text.includes(settled));
    expect(alert?.text).toContain("(nível em observação,");
    expect(alert?.text).not.toContain("probation");
  } finally {
    await db.update(schema.user).set({ locale: null }).where(eq(schema.user.id, "op"));
  }
});

it("still emails the operator about a suspended team, through the system mailer", async () => {
  vi.stubEnv("NOTIFICATIONS_EMAIL_FROM", "MillionSend <notify@mail.system.test>");
  try {
    const system = await createTeam(db, "system");
    await db.insert(schema.domains).values({
      teamId: system,
      name: "mail.system.test",
      region: "us-east-1",
      status: "verified",
      verifiedAt: NOW,
    });
    const suspended = await createTeam(db, "suspended-team");
    await db
      .update(schema.teams)
      .set({ suspendedAt: NOW, suspensionReason: "phishing" })
      .where(eq(schema.teams.id, suspended));
    await db.insert(schema.teamMonitor).values({
      teamId: suspended,
      sentTotal: 2,
      firstSendAt: new Date(NOW.getTime() - 3600_000),
    });
    const judge = fakeJudge(async () => ({ score: 100 }));
    const systemMailer = createSystemMailer({ db, keyring, enqueueSend: async () => {} });
    for (let i = 0; i < 60; i += 1) {
      const [row] = await db
        .insert(schema.monitorSamples)
        .values({
          teamId: suspended,
          emailId: await insertEmail("<p>pay here</p>", { team: suspended }),
          kind: "first_sends",
          createdAt: NOW,
        })
        .returning({ id: schema.monitorSamples.id });
      await judgeSample(db, deps(judge, { mailer: systemMailer }), { sampleId: row?.id ?? "" });
    }
    const mailed = await db
      .select({ to: schema.emails.to, tags: schema.emails.tags })
      .from(schema.emails)
      .where(eq(schema.emails.teamId, system));
    expect(mailed).toEqual(
      expect.arrayContaining([
        { to: ["op@example.com"], tags: { millionsend_system: "monitor.alert" } },
        { to: ["op@example.com"], tags: { millionsend_system: "monitor.broadcasts_paused" } },
      ]),
    );
    expect(mailed).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("holds a new team on one phishing verdict from 80 on its shared-domain mail, as on a young domain's", async () => {
  const team = await createTeam(db, "shared-sender");
  await db.insert(schema.teamMonitor).values({ teamId: team, sentTotal: 1, firstSendAt: NOW });
  const emailId = await insertEmail("<p>Confirm your card</p>", {
    team,
    from: "Agent <agent@shared-sender.agents.example>",
  });
  const id = await insertSample({ teamId: team, emailId });
  const phishing: AbuseJudge = {
    provider: "typesafe",
    model: "fake-model",
    judge: async () => ({
      score: 81,
      verdict: "abuse",
      categories: ["payment_redirect"],
      reasons: [],
      impersonatedBrand: null,
      language: "en",
    }),
  };
  expect(
    await judgeSample(db, deps(phishing, { sharedInboxDomain: "agents.example" }), {
      sampleId: id,
    }),
  ).toBe("judged");
  const [held] = await db
    .select({ reason: schema.teams.suspensionReason })
    .from(schema.teams)
    .where(eq(schema.teams.id, team));
  expect(held?.reason).toBe("review");
});

it("keeps a vouched team's clearances, and alerts on each payment lure past the day's alert", async () => {
  const team = await createTeam(db, "vouched-team");
  await db.insert(schema.teamMonitor).values({
    teamId: team,
    sentTotal: 20_000,
    firstSendAt: new Date(NOW.getTime() - 60 * 86_400_000),
    alertedAt: NOW,
    vouchedAt: NOW,
    vouchedBy: "op",
    vouchReason: "checked by hand",
  });
  await db.insert(schema.teamDestinations).values({
    teamId: team,
    domain: "bill-host.example",
    clearedAt: new Date(NOW.getTime() - 86_400_000),
  });
  const verdict = (categories: string[], score = 95): AbuseJudge => ({
    provider: "typesafe",
    model: "fake-model",
    judge: async () => ({
      score,
      verdict: "abuse",
      categories,
      reasons: ["harvests_secrets"],
      impersonatedBrand: null,
      language: "en",
    }),
  });
  const PAY = '<p>Pay <a href="https://bill-host.example/pay">here</a></p>';
  const judgeOne = async (judge: AbuseJudge, html = PAY, screening = false) => {
    const emailId = await insertEmail(html, { team });
    const id = await insertSample({ teamId: team, emailId, kind: "tier", screening });
    expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("judged");
  };
  const alerts = () => sends.filter((s) => s.kind === "monitor.alert" && s.text.includes(team));

  // A screening sample left waiting when the vouch began: its mail already went, nothing parks.
  await judgeOne(verdict(["brand_impersonation"]), PAY, true);
  await judgeOne(verdict(["payment_redirect"], 70));
  expect(alerts()).toHaveLength(0);
  await judgeOne(verdict(["payment_redirect"]));
  await judgeOne(verdict(["payment_redirect"]));
  await judgeOne(
    verdict(["brand_impersonation"]),
    `${PAY}<p>00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D</p>`,
  );
  expect(alerts()).toHaveLength(3);
  const [kept] = await db
    .select()
    .from(schema.teamDestinations)
    .where(eq(schema.teamDestinations.teamId, team));
  expect(kept?.revokedAt).toBeNull();
  expect(await digestCounts(db, team)).toEqual({});
});

it("keeps an operator's clearance through its probation, but for a sure brand lure, a Pix code or a name strangers' pages share", async () => {
  const team = await createTeam(db, "cleared-team");
  await db.insert(schema.teamMonitor).values({
    teamId: team,
    sentTotal: 20_000,
    firstSendAt: new Date(NOW.getTime() - 200 * 86_400_000),
  });
  const yesterday = new Date(NOW.getTime() - 86_400_000);
  const names = [
    "kept-site.example",
    "brand-site.example",
    "pix-site.example",
    "telegra.ph",
    "google.com",
    "judged-only.example",
  ];
  await db.insert(schema.teamDestinations).values(
    names.map((domain) => ({
      teamId: team,
      domain,
      clearedAt: yesterday,
      operatorClearedAt: domain === "judged-only.example" ? null : yesterday,
    })),
  );
  const lure = (categories: string[], score: number): AbuseJudge => ({
    provider: "typesafe",
    model: "fake-model",
    judge: async () => ({
      score,
      verdict: "abuse",
      categories,
      reasons: ["impersonation"],
      impersonatedBrand: null,
      language: "en",
    }),
  });
  const judgeTo = async (url: string, judge: AbuseJudge, extra = "") => {
    const emailId = await insertEmail(`<p><a href="${url}">Open</a></p>${extra}`, { team });
    const id = await insertSample({ teamId: team, emailId, kind: "tier" });
    expect(await judgeSample(db, deps(judge), { sampleId: id })).toBe("judged");
  };
  const revoked = async (domain: string) =>
    (
      await db
        .select({ revokedAt: schema.teamDestinations.revokedAt })
        .from(schema.teamDestinations)
        .where(
          and(eq(schema.teamDestinations.teamId, team), eq(schema.teamDestinations.domain, domain)),
        )
    )[0]?.revokedAt != null;

  await judgeTo("https://kept-site.example/withdraw", lure(["phishing_credentials"], 92));
  expect(await revoked("kept-site.example")).toBe(false);
  await judgeTo("https://brand-site.example/login", lure(["brand_impersonation"], 96));
  expect(await revoked("brand-site.example")).toBe(true);
  await judgeTo(
    "https://pix-site.example/pay",
    lure(["phishing_credentials"], 92),
    "<p>00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D</p>",
  );
  expect(await revoked("pix-site.example")).toBe(true);
  await judgeTo("https://telegra.ph/a-page", lure(["phishing_credentials"], 92));
  expect(await revoked("telegra.ph")).toBe(true);
  await judgeTo("https://docs.google.com/forms/x", lure(["phishing_credentials"], 92));
  expect(await revoked("google.com")).toBe(true);
  await judgeTo("https://judged-only.example/login", lure(["phishing_credentials"], 92));
  expect(await revoked("judged-only.example")).toBe(true);
});

it("notes no parked destination for a site's notice to its own mailbox, but does for a lure there", async () => {
  const team = await createTeam(db, "relay-team");
  await db.insert(schema.teamMonitor).values({
    teamId: team,
    sentTotal: 20_000,
    firstSendAt: new Date(NOW.getTime() - 200 * 86_400_000),
  });
  await db.insert(schema.domains).values({
    teamId: team,
    name: "shop.example",
    region: "us-east-1",
    status: "verified",
    verifiedAt: NOW,
  });
  const judgeRelay = async (categories: string[], link: string) => {
    const id = randomUUID();
    const body = await encryptEmailBody(
      { html: `<a href="https://${link}/x">x</a>`, text: null },
      keyring,
      { teamId: team, rowId: id },
    );
    await db.insert(schema.emails).values({
      id,
      teamId: team,
      from: "Site <form@shop.example>",
      to: ["contact@shop.example"],
      subject: "New message from the contact form",
      latestStatus: "queued",
      bodyCiphertext: body.ciphertext,
      bodyIv: body.iv,
      bodyWrappedDek: body.wrappedDek,
      bodyKeyVersion: body.keyVersion,
    });
    const sampleId = await insertSample({ teamId: team, emailId: id, screening: true });
    const judge: AbuseJudge = {
      provider: "typesafe",
      model: "fake-model",
      judge: async () => ({
        score: 92,
        verdict: "abuse",
        categories,
        reasons: ["impersonation"],
        impersonatedBrand: null,
        language: "en",
      }),
    };
    expect(await judgeSample(db, deps(judge), { sampleId })).toBe("judged");
  };
  await judgeRelay(["unsolicited_bulk"], "relay-link.example");
  expect(await digestCounts(db, team)).toEqual({});
  await judgeRelay(["phishing_credentials"], "lure-link.example");
  expect(await digestCounts(db, team)).toEqual({ destination_parked: 1 });
});
