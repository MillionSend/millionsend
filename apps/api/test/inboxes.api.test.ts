import { randomBytes, randomUUID } from "node:crypto";
import {
  decideRecipient,
  EnvKeyring,
  generateApiKey,
  hashRecipient,
  utcDay,
} from "@millionsend/core";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ApiDeps, createApi } from "../src/app.js";

/** /inboxes/** over one real database: Resend's shapes and errors, inbox-scoped keys, filters. */

const SHARED = "agents.example.test";
const CURSOR_404 =
  "The pagination cursor references an object that does not exist. See https://resend.com/docs/api-reference/pagination for more information.";

let db: Db;
let close: () => Promise<void>;
let app: ReturnType<typeof createApi>;
let teamId: string;
let teamKey: string;
let sendKey: string;
let otherKey: string;
let domainId: string;
const keyring = EnvKeyring.fromBase64(randomBytes(32).toString("base64"));
const queued: string[] = [];

function makeApp(overrides: Partial<ApiDeps> = {}) {
  return createApi({
    db,
    keyring,
    isCloud: true,
    enqueueEmailSend: async () => {},
    enqueueWebhookDeliveries: async (rows) => {
      queued.push(...rows.map((r) => r.endpointId));
    },
    receiving: { mxHost: "mx.millionsend.test", ingestSecret: "s".repeat(40) },
    sharedInboxDomain: SHARED,
    ...overrides,
  });
}

async function key(
  team: string,
  extra: Partial<typeof schema.apiKeys.$inferInsert> = {},
): Promise<string> {
  const k = generateApiKey();
  await db.insert(schema.apiKeys).values({
    teamId: team,
    name: "test",
    tokenPrefix: k.tokenPrefix,
    keyHash: k.keyHash,
    last4: k.last4,
    ...extra,
  });
  return k.token;
}

const call = (token: string, method: string, path: string, body?: unknown, via = app) =>
  via.request(path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;

async function inbox(token: string, body: Record<string, unknown>) {
  const res = await call(token, "POST", "/inboxes", body);
  if (res.status !== 201) throw new Error(`create ${res.status}: ${await res.text()}`);
  return json<{ id: string; email_address: string; receiving: string }>(res);
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  teamId = await createTeam(db, "inbox-api", { sharedInboxDomain: SHARED });
  await db.update(schema.teams).set({ plan: "pro" }).where(eq(schema.teams.id, teamId));
  const [domain] = await db
    .insert(schema.domains)
    .values({
      teamId,
      name: "in.acme.test",
      region: "us-east-1",
      status: "verified",
      receivingEnabled: true,
    })
    .returning({ id: schema.domains.id });
  domainId = domain?.id as string;
  teamKey = await key(teamId);
  sendKey = await key(teamId, { permission: "sending_access" });
  const other = await createTeam(db, "inbox-api-other", { sharedInboxDomain: SHARED });
  otherKey = await key(other);
  app = makeApp();
});
afterAll(() => close());

describe("POST /inboxes and the inbox object", () => {
  it("creates an inbox and answers Resend's fields plus MillionSend's", async () => {
    const res = await call(teamKey, "POST", "/inboxes", {
      email_address: "support@in.acme.test",
      name: "Support",
      from_name: "Acme Support",
    });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(Object.keys(body).sort()).toEqual(
      [
        "object",
        "id",
        "name",
        "email_address",
        "domain_id",
        "receiving_address",
        "from_name",
        "unread",
        "drafts",
        "last_received",
        "created_at",
        "kind",
        "shared",
        "expires_at",
        "quarantined",
        "pending_approval",
        "reply_from_name",
        "receiving",
      ].sort(),
    );
    expect(body).toMatchObject({
      object: "inbox",
      email_address: "support@in.acme.test",
      domain_id: domainId,
      kind: "agent",
      shared: false,
      reply_from_name: "inbox",
      receiving: "enabled",
    });
  });

  it("switches an inbox's receiving off and on, in every answer and at RCPT", async () => {
    const created = await inbox(teamKey, { email_address: "switch@in.acme.test" });
    const path = `/inboxes/${created.id}`;
    const patch = (receiving: unknown) => call(teamKey, "PATCH", path, { receiving });
    expect((await patch("off")).status).toBe(422);
    const off = await patch("disabled");
    expect(off.status).toBe(200);
    expect(await json(off)).toEqual({ ...created, receiving: "disabled" });
    // A client that doesn't know the field changes the rest and leaves it be.
    const renamed = await call(teamKey, "PATCH", path, { name: "Desk" });
    expect(await json(renamed)).toMatchObject({ name: "Desk", receiving: "disabled" });
    expect(await json(await call(teamKey, "GET", path))).toMatchObject({ receiving: "disabled" });
    const list = (await json(await call(teamKey, "GET", "/inboxes?limit=100"))) as {
      data: { id: string; receiving: string }[];
    };
    expect(list.data.find((i) => i.id === created.id)?.receiving).toBe("disabled");
    const rcpt = () => decideRecipient(db, { recipient: "switch@in.acme.test", isCloud: false });
    expect(await rcpt()).toMatchObject({ accept: false, code: 550, enhanced: "5.2.1" });
    // The team's own sends to it bounced meanwhile: on again, nothing blocks them.
    const email = created.email_address;
    await db
      .insert(schema.suppressions)
      .values({ teamId, email, emailHash: hashRecipient(email), reason: "hard_bounce" });
    const cleared: unknown[] = [];
    const via = makeApp({ enqueueSesUnsuppress: async (batch) => void cleared.push(...batch) });
    const on = await call(teamKey, "PATCH", path, { receiving: "enabled" }, via);
    expect(await json(on)).toMatchObject({ receiving: "enabled" });
    expect(cleared).toEqual([{ teamId, email, sourceEmailId: null }]);
    expect(await rcpt()).toMatchObject({ accept: true });
    const born = await inbox(teamKey, {
      email_address: "born-off@in.acme.test",
      receiving: "disabled",
    });
    expect(born.receiving).toBe("disabled");
  });

  it("refuses with Resend's names: 409 in use, 422 domain rules, 403 plan, 429 rate", async () => {
    await inbox(teamKey, { email_address: "dup@in.acme.test" });
    const dup = await call(teamKey, "POST", "/inboxes", { email_address: "dup@in.acme.test" });
    expect(dup.status).toBe(409);
    expect(await json(dup)).toEqual({
      statusCode: 409,
      name: "validation_error",
      message: "This address is already used by an inbox",
    });
    const foreign = await call(teamKey, "POST", "/inboxes", { email_address: "a@other.test" });
    expect(foreign.status).toBe(422);
    const unknownKey = await call(teamKey, "POST", "/inboxes", { kind: "robot" });
    expect(unknownKey.status).toBe(422);
    const extraSafety = await call(teamKey, "POST", "/inboxes", { safety: { colour: "red" } });
    expect(extraSafety.status).toBe(422);

    const freeTeam = await createTeam(db, "inbox-api-free");
    await db.insert(schema.domains).values({
      teamId: freeTeam,
      name: "in.free.test",
      region: "us-east-1",
      status: "verified",
      receivingEnabled: true,
    });
    const freeKey = await key(freeTeam);
    for (const local of ["a", "b", "c"])
      await inbox(freeKey, { email_address: `${local}@in.free.test` });
    const capped = await call(freeKey, "POST", "/inboxes", { email_address: "d@in.free.test" });
    expect(capped.status).toBe(403);
    expect(await json(capped)).toMatchObject({
      name: "validation_error",
      message: "You have reached the inbox limit of your plan. Upgrade to add more.",
    });
    for (let n = 0; n < 10; n += 1) {
      await db.insert(schema.inboxActivity).values({
        teamId: freeTeam,
        inboxId: randomUUID(),
        actor: "system",
        action: "inbox.created",
      });
    }
    await db.delete(schema.inboxes).where(eq(schema.inboxes.teamId, freeTeam));
    const rated = await call(freeKey, "POST", "/inboxes", { email_address: "e@in.free.test" });
    expect(rated.status).toBe(429);
    expect((await json(rated)).name).toBe("rate_limit_exceeded");
    expect(Number(rated.headers.get("retry-after"))).toBeGreaterThan(0);

    const sending = await call(sendKey, "POST", "/inboxes", { email_address: "s@in.acme.test" });
    expect(sending.status).toBe(403);
    const off = await call(
      teamKey,
      "POST",
      "/inboxes",
      { email_address: "off@in.acme.test" },
      makeApp({ receiving: undefined }),
    );
    expect(await json(off)).toMatchObject({
      statusCode: 422,
      message: "This instance does not receive mail",
    });
  });

  it("gives an inbox without an address a random, permanent one on the shared domain", async () => {
    const res = await call(teamKey, "POST", "/inboxes", { name: "Signup bot", kind: "agent" });
    expect(res.status).toBe(201);
    const body = await json<{ email_address: string; shared: boolean; expires_at: string | null }>(
      res,
    );
    expect(body.email_address).toMatch(/^inbox-[a-z0-9]{8}@inbox-api\.agents\.example\.test$/);
    expect(body.shared).toBe(true);
    expect(body.expires_at).toBeNull();
    const never = await call(teamKey, "POST", "/inboxes", { expires_in: null });
    expect(never.status).toBe(201);
    expect((await json(never)).expires_at).toBeNull();
    const year = await call(teamKey, "POST", "/inboxes", { expires_in: "365d" });
    expect(year.status).toBe(201);
  });

  it("names a shared address by username: never cut, redrawn or reserved", async () => {
    const res = await call(teamKey, "POST", "/inboxes", { username: " Leo.Bot ", name: "Leo" });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({
      email_address: "leo.bot@inbox-api.agents.example.test",
      shared: true,
      expires_at: null,
    });
    // The name a long address defaults to goes back as it came.
    const long = await inbox(teamKey, { username: "x".repeat(64) });
    const renamed = await call(teamKey, "PATCH", `/inboxes/${long.id}`, {
      name: long.email_address,
    });
    expect(renamed.status).toBe(200);
    const taken = await call(teamKey, "POST", "/inboxes", { username: "leo.bot" });
    expect(taken.status).toBe(409);
    expect(await json(taken)).toEqual({
      statusCode: 409,
      name: "validation_error",
      message: "This address is already used by an inbox",
    });
    const refused = "username can't be used on the shared domain: pick another";
    const malformed =
      "username must be 1-64 letters, digits and . _ - that start and end with a letter or digit, without two dots in a row";
    const cases: [Record<string, unknown>, string][] = [
      [{ username: "No.Reply" }, refused],
      [{ username: "mailer.daemon" }, refused],
      [{ username: "fwd-agent" }, refused],
      [{ username: "paypalsupport" }, refused],
      [{ username: "a..b" }, malformed],
      [{ username: "-leo" }, malformed],
      [{ username: "leo+news" }, malformed],
      [{ username: "x".repeat(65) }, malformed],
      [
        { username: "leo", email_address: "leo@in.acme.test" },
        "Send username or email_address, not both",
      ],
    ];
    for (const [body, message] of cases) {
      const answer = await call(teamKey, "POST", "/inboxes", body);
      expect(await json(answer), JSON.stringify(body)).toEqual({
        statusCode: 422,
        name: "validation_error",
        message,
      });
    }
  });

  it("takes domain_id: the shared row's gives an address on the team's subdomain, an own domain's one on that domain", async () => {
    const [label] = await db
      .select({ id: schema.sharedInboxDomains.id })
      .from(schema.sharedInboxDomains)
      .where(eq(schema.sharedInboxDomains.teamId, teamId));
    const shared = await call(teamKey, "POST", "/inboxes", {
      domain_id: label?.id,
      username: "desk",
    });
    expect(shared.status).toBe(201);
    expect(await json(shared)).toMatchObject({
      email_address: "desk@inbox-api.agents.example.test",
      domain_id: label?.id,
      shared: true,
    });
    const own = await call(teamKey, "POST", "/inboxes", { domain_id: domainId, username: "sales" });
    expect(await json(own)).toMatchObject({
      email_address: "sales@in.acme.test",
      domain_id: domainId,
      shared: false,
    });
    const foreign = await call(teamKey, "POST", "/inboxes", { domain_id: randomUUID() });
    expect(await json(foreign)).toEqual({
      statusCode: 422,
      name: "validation_error",
      message: "domain_id must be a verified domain of this team: the id of a GET /domains row",
    });
  });

  it("marks an inbox used whenever a key reaches it through its routes", async () => {
    const shared = await inbox(teamKey, {});
    const minted = await call(teamKey, "POST", "/api-keys", { name: "use", inbox_id: shared.id });
    const inboxKey = (await json<{ token: string }>(minted)).token;
    const lastUsed = async () =>
      (
        await db
          .select({ at: schema.inboxes.lastUsedAt })
          .from(schema.inboxes)
          .where(eq(schema.inboxes.id, shared.id))
      )[0]?.at.getTime() ?? 0;
    for (const token of [teamKey, inboxKey]) {
      await db
        .update(schema.inboxes)
        .set({ lastUsedAt: new Date(Date.now() - 2 * 3_600_000) })
        .where(eq(schema.inboxes.id, shared.id));
      expect((await call(token, "GET", `/inboxes/${shared.id}/threads`)).status).toBe(200);
      await vi.waitFor(async () => expect(await lastUsed()).toBeGreaterThan(Date.now() - 60_000));
    }
  });

  it("reads by id or address, lists newest first with Resend's paging errors", async () => {
    const a = await inbox(teamKey, { email_address: "list-a@in.acme.test", kind: "human" });
    const b = await inbox(teamKey, { email_address: "list-b@in.acme.test" });
    const byAddress = await call(teamKey, "GET", "/inboxes/LIST-A%40in.acme.test");
    expect((await json(byAddress)).id).toBe(a.id);
    expect((await call(teamKey, "GET", `/inboxes/${a.id}`)).status).toBe(200);
    expect((await call(otherKey, "GET", `/inboxes/${a.id}`)).status).toBe(404);
    const bad = await call(teamKey, "GET", "/inboxes/not-an-id");
    expect(bad.status).toBe(422);

    const list = await json<{ object: string; has_more: boolean; data: { id: string }[] }>(
      await call(teamKey, "GET", "/inboxes?limit=2"),
    );
    expect(list.object).toBe("list");
    expect(list.data.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(list.has_more).toBe(true);
    const humans = await json<{ data: { id: string }[] }>(
      await call(teamKey, "GET", "/inboxes?kind=human"),
    );
    expect(humans.data.map((i) => i.id)).toEqual([a.id]);

    const limit = await call(teamKey, "GET", "/inboxes?limit=101");
    expect(await json(limit)).toEqual({
      statusCode: 422,
      name: "validation_error",
      message:
        "The pagination limit must be a number between 1 and 100. See https://resend.com/docs/api-reference/pagination for more information.",
    });
    const both = await call(teamKey, "GET", `/inboxes?after=${a.id}&before=${b.id}`);
    expect((await json(both)).message).toBe(
      "You can only pass one of `before` or `after` for pagination. See https://resend.com/docs/api-reference/pagination for more information.",
    );
    const missing = await call(teamKey, "GET", `/inboxes?after=${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect((await json(missing)).message).toBe(CURSOR_404);
    const notId = await call(teamKey, "GET", "/inboxes?after=2026-01-01");
    expect((await json(notId)).message).toBe("The `after` parameter must be an inbox ID.");
  });

  it("updates and deletes; an expired inbox is gone", async () => {
    const created = await inbox(teamKey, { email_address: "change@in.acme.test" });
    const empty = await call(teamKey, "PATCH", `/inboxes/${created.id}`, {});
    expect(empty.status).toBe(422);
    const renamed = await call(teamKey, "PATCH", `/inboxes/${created.id}`, {
      name: "Desk",
      from_name: "",
      expires_in: "2h",
    });
    expect(renamed.status).toBe(200);
    expect(await json(renamed)).toMatchObject({ object: "inbox", name: "Desk", from_name: null });
    const deleted = await call(teamKey, "DELETE", `/inboxes/${created.id}`);
    expect(await json(deleted)).toEqual({ object: "inbox", id: created.id, deleted: true });
    expect((await call(teamKey, "DELETE", `/inboxes/${created.id}`)).status).toBe(404);

    const expiring = await inbox(teamKey, {
      email_address: "brief@in.acme.test",
      expires_in: "1h",
    });
    await db
      .update(schema.inboxes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.inboxes.id, expiring.id));
    const gone = await call(teamKey, "GET", `/inboxes/${expiring.id}`);
    expect(gone.status).toBe(404);
    expect(await json(gone)).toEqual({
      statusCode: 404,
      name: "not_found",
      message: "Inbox not found.",
    });
  });

  it("answers Resend's no-agent shape and refuses agent settings (D9)", async () => {
    const created = await inbox(teamKey, { email_address: "agentless@in.acme.test" });
    expect(await json(await call(teamKey, "GET", `/inboxes/${created.id}/agent`))).toEqual({
      object: "inbox_agent",
      instructions: null,
      tone: null,
      enabled_actions: [],
    });
    const patched = await call(teamKey, "PATCH", `/inboxes/${created.id}/agent`, {
      instructions: "Be nice",
    });
    expect(patched.status).toBe(422);
    expect((await json(patched)).message).toBe(
      "Hosted agent settings are not supported; MillionSend runs no agent of its own",
    );
    expect((await call(teamKey, "GET", `/inboxes/${randomUUID()}/agent`)).status).toBe(404);
  });

  it("reads and patches safety rules", async () => {
    const created = await inbox(teamKey, { email_address: "rules@in.acme.test" });
    const got = await json(await call(teamKey, "GET", `/inboxes/${created.id}/safety`));
    expect(got).toMatchObject({
      object: "inbox_safety",
      inbox_id: created.id,
      accept_from: "verified",
      send_policy: "reply_only",
    });
    const patched = await call(teamKey, "PATCH", `/inboxes/${created.id}/safety`, {
      accept_from: "allowlist",
      allowlist: ["*@Partner.test"],
    });
    expect(await json(patched)).toMatchObject({
      accept_from: "allowlist",
      allowlist: ["*@partner.test"],
    });
    const refused = await call(teamKey, "PATCH", `/inboxes/${created.id}/safety`, { send_cap: 0 });
    expect(refused.status).toBe(422);
    const unknown = await call(teamKey, "PATCH", `/inboxes/${created.id}/safety`, { hidden: true });
    expect(unknown.status).toBe(422);
    // An agent can't weigh a warning: its flags always hold.
    expect(got).toMatchObject({ screening: true, flag_action: "quarantine" });
    const warn = await call(teamKey, "PATCH", `/inboxes/${created.id}/safety`, {
      flag_action: "warn",
    });
    expect(warn.status).toBe(422);
    const people = await inbox(teamKey, { email_address: "people@in.acme.test", kind: "human" });
    const peopleRules = await json(await call(teamKey, "GET", `/inboxes/${people.id}/safety`));
    expect(peopleRules).toMatchObject({ screening: true, flag_action: "warn" });
    const held = await call(teamKey, "PATCH", `/inboxes/${people.id}/safety`, {
      flag_action: "quarantine",
    });
    expect(await json(held)).toMatchObject({ flag_action: "quarantine" });
  });
});

describe("the shared domain's name review", () => {
  const JUDGE_URL = "https://judge.example.test";
  /** The judge's noul per question, or "down" for one that answers 500. */
  let jev: Record<string, number> | "down" = {};
  /** Each review's names, by field. */
  const asked: Record<string, string>[] = [];
  let judgedTeam: string;
  let judgedKey: string;
  let judged: ReturnType<typeof createApi>;

  const review = (body: Record<string, unknown>) =>
    call(judgedKey, "POST", "/inboxes", body, judged);
  const unavailable = {
    statusCode: 503,
    name: "name_review_unavailable",
    message:
      "This name couldn't be reviewed right now: try again shortly, or leave username out for a random address",
  };
  const refusedAs = (field: string) => ({
    statusCode: 422,
    name: "validation_error",
    message: `${field} can't be used on the shared domain: pick another`,
  });

  beforeAll(async () => {
    judgedTeam = await createTeam(db, "judged-desk", { sharedInboxDomain: SHARED });
    await db.update(schema.teams).set({ plan: "pro" }).where(eq(schema.teams.id, judgedTeam));
    judgedKey = await key(judgedTeam);
    // The review is built from ABUSE_JUDGE* when the routes are registered.
    vi.stubEnv("ABUSE_JUDGE", "typesafe");
    vi.stubEnv("ABUSE_JUDGE_BASE_URL", JUDGE_URL);
    vi.stubEnv("ABUSE_JUDGE_API_KEY", "test-key");
    judged = makeApp();
    vi.unstubAllEnvs();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe(`${JUDGE_URL}/v1/systemone`);
      const body = JSON.parse(String(init.body)) as {
        state: Record<string, string>;
        questions: Record<string, unknown>;
      };
      const fields = Object.keys(body.questions);
      asked.push(Object.fromEntries(fields.map((field) => [field, body.state[field] ?? ""])));
      if (jev === "down") return new Response("unavailable", { status: 500 });
      const nouls = jev;
      return Response.json({
        answers: Object.fromEntries(
          fields.map((field) => [field, { type: "noul", noul: nouls[field] ?? 0 }]),
        ),
      });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("answers 503 with retry-after 300 while the team's subdomain waits for its name review, spending no review", async () => {
    const pendingKey = await key(await createTeam(db, "pending-desk"));
    jev = {};
    asked.length = 0;
    for (const body of [{ name: "Signups" }, { username: "leo", from_name: "Leo" }]) {
      const res = await call(pendingKey, "POST", "/inboxes", body, judged);
      expect(res.status, JSON.stringify(body)).toBe(503);
      expect(res.headers.get("retry-after")).toBe("300");
      expect(await json(res)).toEqual({
        statusCode: 503,
        name: "name_review_unavailable",
        message:
          "Your team's subdomain on the shared domain is waiting for its name review: try again shortly",
      });
    }
    expect(asked).toEqual([]);
  });

  it("reviews a chosen username and from_name: 422 refused, 503 with retry-after while down", async () => {
    jev = "down";
    for (const body of [{ username: "leo" }, { from_name: "Leo" }]) {
      const res = await review(body);
      expect(res.status, JSON.stringify(body)).toBe(503);
      expect(res.headers.get("retry-after")).toBe("60");
      expect(await json(res)).toEqual(unavailable);
    }
    jev = { username: 0.9 };
    expect(await json(await review({ username: "examplebank", from_name: "Leo" }))).toEqual(
      refusedAs("username"),
    );
    jev = { from_name: 0.9 };
    expect(await json(await review({ username: "leo", from_name: "Example Bank" }))).toEqual(
      refusedAs("from_name"),
    );
    jev = {};
    asked.length = 0;
    const created = await review({ username: "leo", from_name: "Leo" });
    expect(created.status).toBe(201);
    expect(await json(created)).toMatchObject({ from_name: "Leo", expires_at: null });
    expect(asked).toEqual([{ username: "leo", from_name: "Leo" }]);
  });

  it("reviews a new from_name on PATCH, on shared inboxes only", async () => {
    jev = {};
    const shared = await json<{ id: string }>(await review({}));
    const patch = (id: string, body: Record<string, unknown>, token = judgedKey) =>
      call(token, "PATCH", `/inboxes/${id}`, body, judged);
    jev = "down";
    const down = await patch(shared.id, { from_name: "Desk" });
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("60");
    expect(await json(down)).toEqual(unavailable);
    // The name is internal and never reviewed.
    expect((await patch(shared.id, { name: "Front desk" })).status).toBe(200);
    jev = { from_name: 0.8 };
    expect(await json(await patch(shared.id, { from_name: "Example Bank" }))).toEqual(
      refusedAs("from_name"),
    );
    jev = {};
    expect(
      await json(await patch(shared.id, { from_name: "Desk", expires_in: null })),
    ).toMatchObject({ from_name: "Desk", expires_at: null });
    jev = "down";
    const own = await inbox(teamKey, { email_address: "reviewless@in.acme.test" });
    expect((await patch(own.id, { from_name: "Desk" }, teamKey)).status).toBe(200);
  });

  it("stops reviewing for the day once the team's refusals reach 20: 429 until tomorrow", async () => {
    const c = schema.usageCounters;
    await db
      .insert(c)
      .values({ teamId: judgedTeam, day: utcDay(), sharedNameRefusals: 20 })
      .onConflictDoUpdate({ target: [c.teamId, c.day], set: { sharedNameRefusals: 20 } });
    jev = {};
    asked.length = 0;
    const shared = await json<{ id: string }>(await review({}));
    for (const res of [
      await review({ username: "desk" }),
      await call(judgedKey, "PATCH", `/inboxes/${shared.id}`, { from_name: "Desk" }, judged),
    ]) {
      expect(res.status).toBe(429);
      expect(await json(res)).toEqual({
        statusCode: 429,
        name: "rate_limit_exceeded",
        message:
          "Too many names were refused today: try again tomorrow, or leave username out for a random address",
      });
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect(asked).toEqual([]);
  });
});

describe("labels and threads over HTTP", () => {
  let inboxId: string;
  let threadId: string;

  beforeAll(async () => {
    inboxId = (await inbox(teamKey, { email_address: "threads@in.acme.test" })).id;
    const [thread] = await db
      .insert(schema.inboxThreads)
      .values({ teamId, inboxId, subject: "Question" })
      .returning({ id: schema.inboxThreads.id });
    threadId = thread?.id as string;
    const [row] = await db
      .insert(schema.receivedEmails)
      .values({
        teamId,
        domainIds: [domainId],
        rawSha256: randomUUID(),
        messageId: "<q@sender.test>",
        from: "ana@sender.test",
        receivedFor: ["threads@in.acme.test"],
        subject: "Question",
        envelope: { mailFrom: "ana@sender.test", clientIp: "192.0.2.1", helo: "h", tls: null },
        authentication: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
        sizeBytes: 1,
        catchAll: false,
      })
      .returning({ id: schema.receivedEmails.id });
    await db.insert(schema.receivedEmailInboxes).values({
      receivedEmailId: row?.id as string,
      inboxId,
      teamId,
      threadId,
      address: "threads@in.acme.test",
      senderTrust: "external",
      verdict: "clean",
      deliveredAt: new Date(),
    });
  });

  it("creates, lists, renames and deletes labels with Resend's acks", async () => {
    const created = await call(teamKey, "POST", `/inboxes/${inboxId}/labels`, {
      name: "Billing",
      color: "#e93d82",
    });
    expect(created.status).toBe(201);
    const label = await json<{ id: string }>(created);
    expect(label).toEqual({
      object: "inbox_label",
      id: label.id,
      name: "Billing",
      color: "#E93D82",
      created_at: expect.any(String),
    });
    const list = await json(await call(teamKey, "GET", `/inboxes/${inboxId}/labels`));
    expect(list).toEqual({ object: "list", data: [expect.objectContaining({ id: label.id })] });
    const dup = await call(teamKey, "POST", `/inboxes/${inboxId}/labels`, { name: "billing" });
    expect(dup.status).toBe(422);
    expect(
      await json(
        await call(teamKey, "PATCH", `/inboxes/${inboxId}/labels/${label.id}`, { name: "Bills" }),
      ),
    ).toMatchObject({ object: "inbox_label", id: label.id, name: "Bills" });
    const applied = await call(teamKey, "PATCH", `/inboxes/${inboxId}/threads/${threadId}`, {
      label_id: label.id,
    });
    expect(await json(applied)).toMatchObject({ labels: [{ id: label.id, name: "Bills" }] });
    expect(
      await json(await call(teamKey, "DELETE", `/inboxes/${inboxId}/labels/${label.id}`)),
    ).toEqual({
      object: "inbox_label",
      id: label.id,
      deleted: true,
    });
    const gone = await call(teamKey, "DELETE", `/inboxes/${inboxId}/labels/${label.id}`);
    expect(await json(gone)).toEqual({
      statusCode: 404,
      name: "not_found",
      message: `Label "${label.id}" not found.`,
    });
  });

  it("lists, searches, reads and trashes threads with Resend's errors", async () => {
    const list = await json<{ data: { id: string; subject: string }[] }>(
      await call(teamKey, "GET", `/inboxes/${inboxId}/threads`),
    );
    expect(list.data.map((t) => t.id)).toEqual([threadId]);
    const search = await json<{ data: { id: string; highlights: unknown }[] }>(
      await call(teamKey, "GET", `/inboxes/${inboxId}/threads/search?query=question`),
    );
    expect(search.data).toEqual([
      expect.objectContaining({ id: threadId, highlights: { subject: ["**Question**"] } }),
    ]);
    const errors: [string, string][] = [
      [
        "?folders=inbox,drafts",
        'The `folders` value "drafts" must be one of: inbox, archive, spam, sent, trash.',
      ],
      ["?labels=billing", 'The `labels` value "billing" must be a valid UUID.'],
      [
        `?labels=${Array.from({ length: 60 }, () => randomUUID()).join(",")}`,
        "The `labels` parameter must contain at most 50 label IDs, but received 60.",
      ],
      ["?read=yes", "The `read` parameter must be `true` or `false`."],
      [
        "?after=2026-09-01",
        "The `after` parameter must be a thread ID. To filter by date, use `GET /inboxes/:id/threads/search` with `start_date`.",
      ],
      [
        "?before=2026-09-01",
        "The `before` parameter must be a thread ID. To filter by date, use `GET /inboxes/:id/threads/search` with `end_date`.",
      ],
      [
        "/search?from=a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y",
        "The `from` parameter must contain at most 20 values, but received 25.",
      ],
      ["/search?has_attachment=maybe", "The `has_attachment` parameter must be `true` or `false`."],
      ["/search?start_date=soon", "The `start_date` must be a valid ISO 8601 date."],
    ];
    for (const [suffix, message] of errors) {
      const path = suffix.startsWith("/search")
        ? `/inboxes/${inboxId}/threads${suffix}`
        : `/inboxes/${inboxId}/threads${suffix}`;
      const res = await call(teamKey, "GET", path);
      expect(res.status, suffix).toBe(422);
      expect((await json(res)).message, suffix).toBe(message);
    }
    const repeated = await call(
      teamKey,
      "GET",
      `/inboxes/${inboxId}/threads?folders=inbox&folders=sent`,
    );
    expect(repeated.status).toBe(422);
    const label404 = await call(
      teamKey,
      "GET",
      `/inboxes/${inboxId}/threads?labels=${randomUUID()}`,
    );
    expect(label404.status).toBe(404);
    const noInbox = await call(teamKey, "GET", `/inboxes/${randomUUID()}/threads`);
    expect((await json(noInbox)).message).toBe("Inbox not found.");

    expect(
      await json(await call(teamKey, "GET", `/inboxes/${inboxId}/threads/${threadId}`)),
    ).toEqual({
      object: "inbox_thread",
      id: threadId,
      subject: "Question",
      folder: "inbox",
      labels: [],
      read: false,
      quarantined: 0,
    });
    const noThread = await call(teamKey, "GET", `/inboxes/${inboxId}/threads/${randomUUID()}`);
    expect((await json(noThread)).message).toBe("Thread not found.");
    expect(
      (await call(teamKey, "PATCH", `/inboxes/${inboxId}/threads/${threadId}`, {})).status,
    ).toBe(422);
    expect(
      (await call(teamKey, "PATCH", `/inboxes/${inboxId}/threads/${threadId}`, { folder: "sent" }))
        .status,
    ).toBe(422);
    const emails = await json<{ data: { id: string; direction: string }[] }>(
      await call(teamKey, "GET", `/inboxes/${inboxId}/threads/${threadId}/emails`),
    );
    expect(emails.data.map((e) => e.direction)).toEqual(["inbound"]);
    expect(
      await json(await call(teamKey, "DELETE", `/inboxes/${inboxId}/threads/${threadId}`)),
    ).toEqual({
      object: "inbox_thread",
      id: threadId,
      deleted: true,
    });
    expect(
      await json(await call(teamKey, "DELETE", `/inboxes/${inboxId}/threads/${threadId}`)),
    ).toEqual({
      object: "inbox_thread",
      id: threadId,
      deleted: false,
    });
    await call(teamKey, "PATCH", `/inboxes/${inboxId}/threads/${threadId}`, { folder: "inbox" });
  });

  it("lists quarantined mail for owners", async () => {
    const list = await json(await call(teamKey, "GET", `/inboxes/${inboxId}/quarantine`));
    expect(list).toEqual({ object: "list", has_more: false, data: [] });
  });
});

describe("inbox-scoped API keys", () => {
  let own: { id: string; email_address: string };
  let other: { id: string; email_address: string };
  let inboxKey: string;

  beforeAll(async () => {
    own = await inbox(teamKey, { email_address: "scoped@in.acme.test" });
    other = await inbox(teamKey, { email_address: "unscoped@in.acme.test" });
    const minted = await call(teamKey, "POST", "/api-keys", { name: "agent", inbox_id: own.id });
    expect(minted.status).toBe(200);
    inboxKey = (await json<{ token: string }>(minted)).token;
  });

  it("reaches its own inbox's routes and nothing else", async () => {
    const listed = await json<{ data: { id: string }[] }>(await call(inboxKey, "GET", "/inboxes"));
    expect(listed.data.map((i) => i.id)).toEqual([own.id]);
    expect((await call(inboxKey, "GET", `/inboxes/${own.id}`)).status).toBe(200);
    expect(
      (await call(inboxKey, "GET", `/inboxes/${encodeURIComponent(own.email_address)}`)).status,
    ).toBe(200);
    expect(
      (await call(inboxKey, "GET", `/inboxes/${encodeURIComponent(other.email_address)}`)).status,
    ).toBe(404);
    expect((await call(inboxKey, "GET", `/inboxes/${own.id}/safety`)).status).toBe(200);
    expect((await call(inboxKey, "GET", `/inboxes/${own.id}/threads`)).status).toBe(200);
    expect((await call(inboxKey, "GET", "/emails/receiving")).status).toBe(200);
    const refused: [string, string, unknown?][] = [
      ["GET", `/inboxes/${other.id}`],
      ["GET", `/inboxes/${other.id}/threads`],
      ["POST", "/inboxes", { name: "x" }],
      ["PATCH", `/inboxes/${own.id}`, { name: "x" }],
      ["DELETE", `/inboxes/${own.id}`],
      ["PATCH", `/inboxes/${own.id}/safety`, { screening: false }],
      ["GET", `/inboxes/${own.id}/quarantine`],
      ["POST", `/inboxes/${own.id}/quarantine/${randomUUID()}/release`, {}],
      ["GET", "/domains"],
      ["GET", "/api-keys"],
      ["POST", "/api-keys", { name: "child" }],
      ["GET", "/webhooks"],
      ["GET", "/emails"],
      ["GET", "/usage"],
      ["DELETE", `/emails/receiving/${randomUUID()}`],
    ];
    for (const [method, path, body] of refused) {
      const res = await call(inboxKey, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await json(res), `${method} ${path}`).toEqual({
        statusCode: 403,
        name: "restricted_api_key",
        message: "This API key is restricted to one inbox",
      });
    }
    const held = await call(inboxKey, "GET", `/inboxes/${own.id}/threads?include_quarantined=true`);
    expect(held.status).toBe(403);
    expect((await json(held)).message).toBe("include_quarantined needs a full access key");
  });

  it("mints only under the rules: full access, no domain, its team's inbox, at most 5", async () => {
    const mint = (body: Record<string, unknown>, token = teamKey) =>
      call(token, "POST", "/api-keys", body);
    expect((await mint({ name: "s", inbox_id: own.id, permission: "sending_access" })).status).toBe(
      422,
    );
    expect((await mint({ name: "d", inbox_id: own.id, domain_id: domainId })).status).toBe(422);
    expect((await mint({ name: "f", inbox_id: randomUUID() })).status).toBe(422);
    const foreignInbox = await inbox(otherKey, {});
    expect((await mint({ name: "o", inbox_id: foreignInbox.id })).status).toBe(422);
    const scopedDomainKey = await key(teamId, { domainId });
    expect((await mint({ name: "x", inbox_id: own.id }, scopedDomainKey)).status).toBe(403);
    for (let n = 1; n < 5; n += 1)
      expect((await mint({ name: `k${n}`, inbox_id: own.id })).status).toBe(200);
    const sixth = await mint({ name: "k6", inbox_id: own.id });
    expect(sixth.status).toBe(422);
    expect((await json(sixth)).message).toBe(
      "An inbox can have at most 5 active API keys; revoke one first",
    );
    const items = await json<{ data: { inbox_id: string | null }[] }>(
      await call(teamKey, "GET", "/api-keys"),
    );
    expect(items.data.filter((k) => k.inbox_id === own.id)).toHaveLength(5);
    const activity = await db
      .select({ action: schema.inboxActivity.action })
      .from(schema.inboxActivity)
      .where(
        and(
          eq(schema.inboxActivity.inboxId, own.id),
          eq(schema.inboxActivity.action, "key.created"),
        ),
      );
    expect(activity).toHaveLength(5);
  });

  it("is revoked, never widened, when its inbox is deleted", async () => {
    const doomed = await inbox(teamKey, { email_address: "doomed@in.acme.test" });
    const minted = await call(teamKey, "POST", "/api-keys", {
      name: "doomed",
      inbox_id: doomed.id,
    });
    const token = (await json<{ token: string }>(minted)).token;
    expect((await call(token, "GET", "/inboxes")).status).toBe(200);
    expect((await call(teamKey, "DELETE", `/inboxes/${doomed.id}`)).status).toBe(200);
    expect((await call(token, "GET", "/inboxes")).status).toBe(401);
    expect((await call(token, "GET", "/domains")).status).toBe(401);
  });

  it("stops working when its inbox expires, before the sweep revokes it (S21)", async () => {
    const brief = await inbox(teamKey, {
      email_address: "brief-key@in.acme.test",
      expires_in: "1h",
    });
    const minted = await call(teamKey, "POST", "/api-keys", { name: "brief", inbox_id: brief.id });
    const token = (await json<{ token: string }>(minted)).token;
    expect((await call(token, "GET", "/emails/receiving")).status).toBe(200);
    await db
      .update(schema.inboxes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.inboxes.id, brief.id));
    expect((await call(token, "GET", "/emails/receiving")).status).toBe(401);
  });
});

describe("domain-scoped API keys", () => {
  it("reach only their domain's inboxes, as their received-mail reads do", async () => {
    await db.insert(schema.domains).values({
      teamId,
      name: "elsewhere.acme.test",
      region: "us-east-1",
      status: "verified",
      receivingEnabled: true,
    });
    const own = await inbox(teamKey, { email_address: "dk-own@in.acme.test" });
    const outside = [
      await inbox(teamKey, { email_address: "dk-other@elsewhere.acme.test" }),
      await inbox(teamKey, {}),
    ];
    const scoped = await key(teamId, { domainId });
    const listed = await json<{ data: { id: string }[] }>(
      await call(scoped, "GET", "/inboxes?limit=100"),
    );
    expect(listed.data.map((i) => i.id)).toContain(own.id);
    expect((await call(scoped, "GET", `/inboxes/${own.id}/threads`)).status).toBe(200);
    for (const { id, email_address } of outside) {
      expect(listed.data.map((i) => i.id)).not.toContain(id);
      for (const [method, path, body] of [
        ["GET", `/inboxes/${id}`],
        ["GET", `/inboxes/${encodeURIComponent(email_address)}`],
        ["GET", `/inboxes/${id}/threads`],
        ["GET", `/inboxes/${id}/quarantine`],
        ["GET", `/inboxes/${id}/codes/latest`],
        ["PATCH", `/inboxes/${id}`, { name: "x" }],
        ["PATCH", `/inboxes/${id}/safety`, { screening: false }],
        ["DELETE", `/inboxes/${id}`],
      ] as [string, string, unknown?][]) {
        expect((await call(scoped, method, path, body)).status, `${method} ${path}`).toBe(404);
      }
    }
    for (const body of [{ email_address: "dk-new@elsewhere.acme.test" }, {}]) {
      const refused = await call(scoped, "POST", "/inboxes", body);
      expect(refused.status).toBe(403);
      expect((await json(refused)).name).toBe("restricted_api_key");
    }
    expect(
      (await call(scoped, "POST", "/inboxes", { email_address: "dk-new@in.acme.test" })).status,
    ).toBe(201);
  });
});

describe("webhook inbox_ids", () => {
  it("filters inbox events to the named inboxes and forgets deleted ones", async () => {
    const a = await inbox(teamKey, { email_address: "hook-a@in.acme.test" });
    const b = await inbox(teamKey, { email_address: "hook-b@in.acme.test" });
    const create = (body: Record<string, unknown>) =>
      call(teamKey, "POST", "/webhooks", {
        endpoint: "https://hooks.example.test/in",
        events: ["inbox.updated"],
        ...body,
      });
    const foreign = await create({ inbox_ids: [randomUUID()] });
    expect(foreign.status).toBe(422);
    const filtered = (await json<{ id: string }>(await create({ inbox_ids: [a.id.toUpperCase()] })))
      .id;
    const everyInbox = (await json<{ id: string }>(await create({}))).id;
    expect(await json(await call(teamKey, "GET", `/webhooks/${filtered}`))).toMatchObject({
      inbox_ids: [a.id],
    });
    expect(await json(await call(teamKey, "GET", `/webhooks/${everyInbox}`))).toMatchObject({
      inbox_ids: null,
    });

    await call(teamKey, "PATCH", `/inboxes/${a.id}`, { name: "A" });
    await call(teamKey, "PATCH", `/inboxes/${b.id}`, { name: "B" });
    const hooksFor = async (endpointId: string) =>
      (
        await db
          .select({ payload: schema.webhookDeliveries.payload })
          .from(schema.webhookDeliveries)
          .where(eq(schema.webhookDeliveries.endpointId, endpointId))
      ).map((d) => (d.payload as { data: { inbox_id: string } }).data.inbox_id);
    expect(await hooksFor(filtered)).toEqual([a.id]);
    expect((await hooksFor(everyInbox)).sort()).toEqual([a.id, b.id].sort());

    await call(teamKey, "DELETE", `/inboxes/${a.id}`);
    expect(await json(await call(teamKey, "GET", `/webhooks/${filtered}`))).toMatchObject({
      inbox_ids: [],
    });
    expect(
      (await call(teamKey, "PATCH", `/webhooks/${filtered}`, { inbox_ids: null })).status,
    ).toBe(200);
    expect(await json(await call(teamKey, "GET", `/webhooks/${filtered}`))).toMatchObject({
      inbox_ids: null,
    });
  });
});

describe("GET /usage", () => {
  it("reports the plan's inbox limit", async () => {
    const limits = async (plan: "free" | "starter" | "pro") => {
      await db.update(schema.teams).set({ plan }).where(eq(schema.teams.id, teamId));
      return (
        await json<{ limits: { inboxes: number | null } }>(await call(teamKey, "GET", "/usage"))
      ).limits.inboxes;
    };
    expect(await limits("free")).toBe(3);
    expect(await limits("starter")).toBe(25);
    expect(await limits("pro")).toBeNull();
  });
});

describe("openapi", () => {
  it("documents the inbox routes", async () => {
    const doc = await json<{ paths: Record<string, unknown> }>(await app.request("/openapi.json"));
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/inboxes",
        "/inboxes/{inbox_id}",
        "/inboxes/{inbox_id}/safety",
        "/inboxes/{inbox_id}/labels/{label_id}",
        "/inboxes/{inbox_id}/threads/search",
        "/inboxes/{inbox_id}/threads/{thread_id}/emails/{email_id}",
        "/inboxes/{inbox_id}/quarantine/{email_id}/release",
        "/inboxes/{inbox_id}/codes/latest",
      ]),
    );
  });

  it("documents username, domain_id and the name review's 429 and 503 on create and update, without a shared domain too", async () => {
    const doc = await json<{
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
      components: { schemas: Record<string, { properties: Record<string, unknown> }> };
    }>(await makeApp({ sharedInboxDomain: undefined }).request("/openapi.json"));
    expect(Object.keys(doc.components.schemas.CreateInboxRequest?.properties ?? {})).toEqual(
      expect.arrayContaining(["username", "domain_id"]),
    );
    for (const [path, method] of [
      ["/inboxes", "post"],
      ["/inboxes/{inbox_id}", "patch"],
    ] as const) {
      expect(Object.keys(doc.paths[path]?.[method]?.responses ?? {})).toEqual(
        expect.arrayContaining(["429", "503"]),
      );
    }
  });
});
