import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import type { SesAccountClient } from "@millionsend/ses";
import { createTeam, createTestDb } from "@millionsend/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCaller } from "@/server/routers";
import { createSystemRouter } from "@/server/routers/system";
import { type Context, createCallerFactory, router } from "@/server/trpc";

// awsReadiness never touches the db, so a bare ctx suffices — no test db.
function caller() {
  return createCaller({
    db: {} as Db,
    session: { user: { id: "u1", email: "u1@example.com", name: "u1" } },
    teamId: "team-1",
    role: "owner",
  });
}

// The dev machine may carry real AWS_* vars; pin every input each test.
// vi.stubEnv("", …) + emptyStringAsUndefined makes "unset" deterministic.
function stubAws(vars: Record<string, string>): void {
  for (const key of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_DEFAULT_CHAIN",
    "AWS_REGION",
    "AWS_REGIONS",
    "EMAIL_PROVIDERS",
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
  ]) {
    vi.stubEnv(key, vars[key] ?? "");
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("system.awsReadiness", () => {
  it("reports configured with explicit keys, plus the region", async () => {
    stubAws({
      AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret",
      AWS_REGION: "sa-east-1",
    });
    expect(await caller().system.awsReadiness()).toEqual({
      credentialsConfigured: true,
      defaultProvider: "ses",
      providers: ["ses"],
      sendingReady: true,
      region: "sa-east-1",
      regions: ["sa-east-1"],
    });
  });

  it("with Cloudflare as the default route, is ready on Cloudflare's credentials alone", async () => {
    stubAws({
      EMAIL_PROVIDERS: "cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "acc",
      CLOUDFLARE_API_TOKEN: "token",
    });
    expect(await caller().system.awsReadiness()).toMatchObject({
      credentialsConfigured: false,
      defaultProvider: "cloudflare",
      providers: ["cloudflare"],
      sendingReady: true,
      regions: [],
    });
  });

  it("lists every served region, the default first", async () => {
    stubAws({ AWS_REGIONS: "sa-east-1, us-east-1", AWS_REGION: "sa-east-1" });
    expect(await caller().system.awsReadiness()).toMatchObject({
      region: "sa-east-1",
      regions: ["sa-east-1", "us-east-1"],
    });
  });

  it("reports unconfigured when both keys are unset", async () => {
    stubAws({ AWS_REGION: "us-east-1" });
    expect(await caller().system.awsReadiness()).toMatchObject({
      credentialsConfigured: false,
    });
  });

  it("reports unconfigured when only one of the pair is set", async () => {
    stubAws({ AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_REGION: "us-east-1" });
    expect((await caller().system.awsReadiness()).credentialsConfigured).toBe(false);
  });

  it("honors the explicit AWS_DEFAULT_CHAIN=true opt-in without keys", async () => {
    stubAws({ AWS_DEFAULT_CHAIN: "true", AWS_REGION: "us-east-1" });
    expect((await caller().system.awsReadiness()).credentialsConfigured).toBe(true);
  });

  it("rejects callers without a team context", async () => {
    const anonymous = createCaller({ db: {} as Db, session: null, teamId: null, role: null });
    await expect(anonymous.system.awsReadiness()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });
});

/** Caller over a system router with an injected fake SES account client. */
function sesCaller(client: SesAccountClient | ((region: string) => SesAccountClient)) {
  const factory = createCallerFactory(
    router({
      system: createSystemRouter({
        accountClient: typeof client === "function" ? client : () => client,
      }),
    }),
  );
  return factory({
    db: {} as Db,
    session: { user: { id: "u1", email: "u1@example.com", name: "u1" } },
    teamId: "team-1",
    role: "owner",
  } as Context);
}

describe("system.sesAccount", () => {
  beforeEach(() => {
    stubAws({ AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" });
    vi.stubEnv("AWS_REGION", "us-east-1");
  });

  it("returns the mapped account overview on success", async () => {
    const client: SesAccountClient = {
      async send() {
        return {
          SendingEnabled: true,
          ProductionAccessEnabled: false,
          SendQuota: { Max24HourSend: 200, SentLast24Hours: 3, MaxSendRate: 1 },
        };
      },
    };
    expect(await sesCaller(client).system.sesAccount()).toEqual({
      ok: true,
      region: "us-east-1",
      sendingEnabled: true,
      productionAccess: false,
      enforcementStatus: null,
      pricingPlan: null,
      quota: { max24h: 200, sentLast24h: 3, maxSendRate: 1 },
      committedPerDay: null,
    });
  });

  it("maps credential failures to a typed { ok: false, kind: 'credentials' }", async () => {
    const client: SesAccountClient = {
      async send() {
        throw new Error("The security token included in the request is invalid.");
      },
    };
    expect(await sesCaller(client).system.sesAccount()).toEqual({
      ok: false,
      region: "us-east-1",
      kind: "credentials",
      message: "The security token included in the request is invalid.",
    });
  });

  it("maps other failures to kind 'unreachable' instead of throwing", async () => {
    const client: SesAccountClient = {
      async send() {
        throw new Error("getaddrinfo ENOTFOUND email.sa-east-1.amazonaws.com");
      },
    };
    expect(await sesCaller(client).system.sesAccount()).toMatchObject({
      ok: false,
      kind: "unreachable",
    });
  });

  it("probes the named served region and refuses one the deployment does not serve", async () => {
    vi.stubEnv("AWS_REGIONS", "sa-east-1,us-east-1");
    const asked: string[] = [];
    const caller = sesCaller((region) => ({
      async send() {
        asked.push(region);
        return { ProductionAccessEnabled: region === "sa-east-1" };
      },
    }));
    expect(await caller.system.sesAccount({ region: "us-east-1" })).toMatchObject({
      ok: true,
      region: "us-east-1",
      productionAccess: false,
    });
    expect(await caller.system.sesAccount()).toMatchObject({
      region: "sa-east-1",
      productionAccess: true,
    });
    expect(asked).toEqual(["us-east-1", "sa-east-1"]);
    await expect(caller.system.sesAccount({ region: "eu-west-1" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("features lists the served regions with production access from one cached probe each", async () => {
    vi.stubEnv("AWS_REGIONS", "sa-east-1,us-east-1");
    const asked: string[] = [];
    const caller = sesCaller((region) => ({
      async send() {
        asked.push(region);
        if (region === "us-east-1") throw new Error("throttled");
        return { ProductionAccessEnabled: true };
      },
    }));
    const expected = [
      { code: "sa-east-1", production: true },
      { code: "us-east-1", production: false },
    ];
    expect((await caller.system.features()).regions).toEqual(expected);
    // A second read within the minute reuses the answers.
    expect((await caller.system.features()).regions).toEqual(expected);
    expect(asked).toEqual(["sa-east-1", "us-east-1"]);
  });

  it("features serves an expired answer at once and refreshes it in the background", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("AWS_REGIONS", "sa-east-1");
      let production = false;
      const asked: string[] = [];
      const caller = sesCaller((region) => ({
        async send() {
          asked.push(region);
          return { ProductionAccessEnabled: production };
        },
      }));
      expect((await caller.system.features()).regions).toEqual([
        { code: "sa-east-1", production: false },
      ]);
      production = true;
      vi.advanceTimersByTime(61_000);
      // The stale answer comes back; the refreshing probe has been issued.
      expect((await caller.system.features()).regions).toEqual([
        { code: "sa-east-1", production: false },
      ]);
      expect(asked).toEqual(["sa-east-1", "sa-east-1"]);
      expect((await caller.system.features()).regions).toEqual([
        { code: "sa-east-1", production: true },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("features probes nothing without credentials", async () => {
    stubAws({ AWS_REGIONS: "sa-east-1" });
    const asked: string[] = [];
    const caller = sesCaller((region) => ({
      async send() {
        asked.push(region);
        return {};
      },
    }));
    expect((await caller.system.features()).regions).toEqual([
      { code: "sa-east-1", production: false },
    ]);
    expect(asked).toEqual([]);
  });

  it("features says whether the instance takes mail at all", async () => {
    stubAws({ AWS_REGIONS: "sa-east-1" });
    const caller = sesCaller(() => ({ send: async () => ({}) }));
    vi.stubEnv("RECEIVING_MX_HOST", "");
    expect(await caller.system.features()).toMatchObject({ receiving: false });
    vi.stubEnv("RECEIVING_MX_HOST", "mx.example.net");
    expect(await caller.system.features()).toMatchObject({ receiving: true });
  });
});

describe("system.instanceSettings", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
    await db.insert(schema.user).values([
      { id: "u1", name: "u1", email: "u1@example.com", createdAt: new Date(0) },
      { id: "u2", name: "u2", email: "u2@example.com", createdAt: new Date(1) },
    ]);
  });
  afterEach(() => close());

  function dbCaller(role: "owner" | "admin" | "member", userId = "u1") {
    return createCaller({
      db,
      session: { user: { id: userId, email: `${userId}@example.com`, name: userId } },
      teamId: "team-1",
      role,
    });
  }

  it("resolves precedence db > env > built-in default, reporting the source", async () => {
    vi.stubEnv("SES_MAX_SEND_RATE", "");
    vi.stubEnv("EMAIL_RETENTION_DAYS", "");
    const owner = dbCaller("owner");
    expect(await owner.system.instanceSettings.get()).toMatchObject({
      sesMaxSendRate: { value: 14, source: "default" },
      emailRetentionDays: { value: 30, source: "default" },
    });

    vi.stubEnv("SES_MAX_SEND_RATE", "5");
    vi.stubEnv("EMAIL_RETENTION_DAYS", "60");
    expect(await owner.system.instanceSettings.get()).toMatchObject({
      sesMaxSendRate: { value: 5, source: "env" },
      emailRetentionDays: { value: 60, source: "env" },
    });

    await owner.system.instanceSettings.update({ sesMaxSendRate: 9, emailRetentionDays: 7 });
    expect(await owner.system.instanceSettings.get()).toMatchObject({
      sesMaxSendRate: { value: 9, source: "db" },
      emailRetentionDays: { value: 7, source: "db" },
    });
  });

  it("null clears an override back to env, field by field", async () => {
    vi.stubEnv("SES_MAX_SEND_RATE", "5");
    vi.stubEnv("EMAIL_RETENTION_DAYS", "");
    const owner = dbCaller("owner");
    await owner.system.instanceSettings.update({ sesMaxSendRate: 9, emailRetentionDays: 7 });
    await owner.system.instanceSettings.update({ sesMaxSendRate: null, emailRetentionDays: 7 });
    expect(await owner.system.instanceSettings.get()).toMatchObject({
      sesMaxSendRate: { value: 5, source: "env" },
      emailRetentionDays: { value: 7, source: "db" },
    });
  });

  it("rejects out-of-range values", async () => {
    const owner = dbCaller("owner");
    await expect(
      owner.system.instanceSettings.update({ sesMaxSendRate: 0, emailRetentionDays: 7 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.system.instanceSettings.update({ sesMaxSendRate: 201, emailRetentionDays: 7 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      owner.system.instanceSettings.update({ sesMaxSendRate: 1, emailRetentionDays: 3651 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("members may read but never write; admins may write", async () => {
    const member = dbCaller("member");
    expect(await member.system.instanceSettings.get()).toMatchObject({ canEdit: false });
    await expect(
      member.system.instanceSettings.update({ sesMaxSendRate: 9, emailRetentionDays: 7 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await dbCaller("admin").system.instanceSettings.update({
      sesMaxSendRate: 9,
      emailRetentionDays: 7,
    });
    expect(await member.system.instanceSettings.get()).toMatchObject({
      sesMaxSendRate: { value: 9, source: "db" },
    });
  });

  it("rejects a later team's owner because team ownership is not instance ownership", async () => {
    const otherOwner = dbCaller("owner", "u2");
    expect(await otherOwner.system.instanceSettings.get()).toMatchObject({ canEdit: false });
    await expect(
      otherOwner.system.instanceSettings.update({ sesMaxSendRate: 9, emailRetentionDays: 7 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("never permits tenant users to change instance settings in cloud mode", async () => {
    vi.stubEnv("IS_CLOUD", "true");
    const operator = dbCaller("owner");
    expect(await operator.system.instanceSettings.get()).toMatchObject({ canEdit: false });
    await expect(
      operator.system.instanceSettings.update({ sesMaxSendRate: 9, emailRetentionDays: 7 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("hides instance-wide facts from cloud tenants who are not the operator", async () => {
    vi.stubEnv("IS_CLOUD", "true");
    const tenant = dbCaller("owner", "u2");
    for (const read of [
      () => tenant.system.instanceSettings.get(),
      () => tenant.system.awsReadiness(),
      () => tenant.system.sesEnv(),
      () => tenant.system.sesAccount(),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    // Tenant screens still learn what they need from the ungated facts.
    expect(await tenant.system.features()).toMatchObject({ trackingRequiresSubdomain: true });
    // The operator's own account keeps reading them.
    expect(await dbCaller("owner").system.awsReadiness()).toHaveProperty("credentialsConfigured");
  });

  it("offers Cloudflare's route to every team on self-host, on cloud to the operator's alone", async () => {
    stubAws({
      AWS_REGION: "us-east-1",
      EMAIL_PROVIDERS: "ses,cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "acc",
      CLOUDFLARE_API_TOKEN: "token",
    });
    // The route's production probe asks Cloudflare: never over the network here.
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    const [operator, tenant] = [await createTeam(db, "operator"), await createTeam(db, "tenant")];
    await db.insert(schema.teamMembers).values([
      { teamId: operator, userId: "u1", role: "owner" },
      { teamId: tenant, userId: "u2", role: "owner" },
    ]);
    const routes = async (teamId: string, userId: string) => {
      const { system } = createCaller({
        db,
        session: { user: { id: userId, email: `${userId}@example.com`, name: userId } },
        teamId,
        role: "owner",
      });
      return (await system.features()).regions.map((r) => r.code);
    };
    try {
      expect(await routes(tenant, "u2")).toEqual(["us-east-1", "cloudflare"]);
      vi.stubEnv("IS_CLOUD", "true");
      expect(await routes(tenant, "u2")).toEqual(["us-east-1"]);
      expect(await routes(operator, "u1")).toEqual(["us-east-1", "cloudflare"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("system.sesEnv / system.eventsHealth", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ db, close } = await createTestDb());
    await db.insert(schema.user).values([
      { id: "u1", name: "u1", email: "u1@example.com", createdAt: new Date(0) },
      { id: "u2", name: "u2", email: "u2@example.com", createdAt: new Date(1) },
    ]);
  });
  afterEach(() => close());

  function dbCaller(role: "owner" | "admin" | "member", userId = "u1") {
    return createCaller({
      db,
      session: { user: { id: userId, email: `${userId}@example.com`, name: userId } },
      teamId: "team-1",
      role,
    });
  }

  it("reports whether SNS topics and the configuration set are configured, plus event health", async () => {
    vi.stubEnv("SNS_TOPIC_ARNS", "arn:aws:sns:us-east-1:123456789012:ms-events");
    vi.stubEnv("SES_CONFIGURATION_SET", "millionsend");
    expect(await dbCaller("owner").system.sesEnv()).toMatchObject({
      snsTopicsConfigured: true,
      configurationSetConfigured: true,
      eventsHealth: { status: "idle", sentInWindow: 0, lastSesEventAt: null },
    });
  });

  it("reports unset SNS topics and configuration set without touching the db", async () => {
    vi.stubEnv("SNS_TOPIC_ARNS", "");
    vi.stubEnv("SES_CONFIGURATION_SET", "");
    expect(await caller().system.sesEnv()).toMatchObject({
      snsTopicsConfigured: false,
      configurationSetConfigured: false,
      eventsHealth: { status: "idle" },
    });
  });

  it("judges Cloudflare's events by the Worker secret and names the default route", async () => {
    vi.stubEnv("EMAIL_PROVIDERS", "cloudflare,ses");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("CLOUDFLARE_EVENTS_SECRET", "");
    expect(await caller().system.sesEnv()).toMatchObject({
      cloudflareEventsConfigured: false,
      defaultRoute: "cloudflare",
    });
    vi.stubEnv("CLOUDFLARE_EVENTS_SECRET", "a".repeat(64));
    expect(await caller().system.sesEnv()).toMatchObject({ cloudflareEventsConfigured: true });
    vi.stubEnv("EMAIL_PROVIDERS", "ses");
    expect(await caller().system.sesEnv()).toMatchObject({
      cloudflareEventsConfigured: false,
      defaultRoute: expect.not.stringMatching(/^cloudflare$/),
    });
  });

  it("leaves region holds to the console: no dashboard banner feed, on self-host or cloud", async () => {
    await db.insert(schema.regionBreakers).values({
      region: "sa-east-1",
      paused: true,
      reason: {
        metric: "complaint",
        rate: 0.0009,
        limit: 0.001,
        windowHours: 24,
        sent: 5000,
        events: 5,
      },
      pausedAt: new Date(),
    });
    const banner = (role: "owner" | "member", userId: string) =>
      (dbCaller(role, userId).system as unknown as { platformBreakers: () => Promise<unknown> })
        .platformBreakers;
    await expect(banner("member", "u2")()).rejects.toMatchObject({ code: "NOT_FOUND" });
    vi.stubEnv("IS_CLOUD", "true");
    await expect(banner("owner", "u2")()).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(banner("owner", "u1")()).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("eventsHealth is null while ingestion is not configured", async () => {
    vi.stubEnv("SNS_TOPIC_ARNS", "");
    expect(await dbCaller("member").system.eventsHealth()).toBeNull();
  });

  it("eventsHealth reaches every self-host member, with the settings page to act on", async () => {
    vi.stubEnv("SNS_TOPIC_ARNS", "arn:aws:sns:us-east-1:123456789012:ms-events");
    expect(await dbCaller("member", "u2").system.eventsHealth()).toMatchObject({
      status: "idle",
      settingsAvailable: true,
    });
  });

  it("eventsHealth on cloud: null for tenants, shown to the operator without a settings link", async () => {
    vi.stubEnv("SNS_TOPIC_ARNS", "arn:aws:sns:us-east-1:123456789012:ms-events");
    vi.stubEnv("IS_CLOUD", "true");
    expect(await dbCaller("owner", "u2").system.eventsHealth()).toBeNull();
    expect(await dbCaller("owner").system.eventsHealth()).toMatchObject({
      status: "idle",
      settingsAvailable: false,
    });
  });
});
