import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimNotification } from "../src/notifications.js";
import { findBroadcastLikeTeams, USE_BROADCASTS_KIND } from "../src/send-bursts.js";

const NOW = new Date("2026-11-20T18:30:00Z");
const HOUR_MS = 3600_000;
const N = 1200;

let db: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());

/** A team that sent N single-recipient API emails in the last hour. */
async function sender(
  slug: string,
  shape: {
    subject: (i: number) => string;
    marketing: boolean | null;
    headers?: Record<string, string>;
  },
) {
  const teamId = await createTeam(db, slug);
  const rows = await db
    .insert(schema.emails)
    .values(
      Array.from({ length: N }, (_, i) => ({
        teamId,
        from: "news@example.com",
        to: [`r${i}@example.net`],
        subject: shape.subject(i),
        headers: shape.headers ?? null,
        latestStatus: "sent" as const,
        createdAt: new Date(NOW.getTime() - HOUR_MS + i * 1000),
        sentAt: new Date(NOW.getTime() - HOUR_MS + i * 1000),
      })),
    )
    .returning({ id: schema.emails.id });
  const { marketing } = shape;
  if (marketing !== null) {
    await db.insert(schema.emailInsights).values(
      rows.map((r) => ({
        teamId,
        emailId: r.id,
        marketing,
        checks: [],
        scoreTenths: 90,
        scoreVersion: 1,
      })),
    );
  }
  await db
    .insert(schema.usageCountersHourly)
    .values({ teamId, hour: new Date("2026-11-20T17:00:00Z"), sent: N });
  return teamId;
}

const found = async () => (await findBroadcastLikeTeams(db, NOW)).map((t) => t.teamId);

it("flags a newsletter sent through the API, and campaigns with per-recipient subjects", async () => {
  const news = await sender("news", { subject: () => "November digest", marketing: true });
  const named = await sender("named", {
    subject: (i) => `Hi r${i}, our November picks`,
    marketing: true,
  });
  // A notice per issue, each with its own subject, and the sender's own unsubscribe header.
  const notices = await sender("notices", {
    subject: (i) => `Notice ${i % 150}: new listing published`,
    marketing: null,
    headers: { "list-unsubscribe": "<https://example.com/u>" },
  });
  const teams = await findBroadcastLikeTeams(db, NOW);
  expect(teams.map((t) => t.teamId).sort()).toEqual([news, named, notices].sort());
  expect(teams[0]?.apiEmails).toBe(N);
});

it("leaves one-time codes and receipts alone, and teams already told or system teams", async () => {
  const before = await found();
  await sender("otp", { subject: () => "Your sign-in code", marketing: false });
  await sender("receipts", { subject: () => "Your receipt", marketing: null });
  const system = await sender("system", { subject: () => "November digest", marketing: true });
  await db.update(schema.teams).set({ plan: "system" }).where(eq(schema.teams.id, system));
  expect((await found()).sort()).toEqual(before.sort());
  for (const teamId of before) {
    await claimNotification(db, { teamId, kind: USE_BROADCASTS_KIND, periodKey: "once" });
  }
  expect(await found()).toEqual([]);
});
