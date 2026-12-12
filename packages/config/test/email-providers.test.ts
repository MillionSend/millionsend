import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accountMailDeliverable,
  assertEnvConsistency,
  CLOUDFLARE_REGION,
  cloudflareCredentials,
  defaultEmailProvider,
  defaultSendingRegion,
  type Env,
  emailProviders,
  isCloudflareRegion,
  providerForRegion,
  sendingRegions,
  sesRegions,
} from "../src/env.js";

const withEnv = (e: Record<string, unknown>) =>
  ({ IS_CLOUD: false, MASTER_ENCRYPTION_KEY: "key", ...e }) as unknown as Env;

const CLOUDFLARE = { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "token" };

afterEach(() => {
  delete process.env.AWS_DEFAULT_CHAIN;
});

it("offers SES alone when EMAIL_PROVIDERS is unset", () => {
  expect(emailProviders(withEnv({}))).toEqual(["ses"]);
  expect(sendingRegions(withEnv({ AWS_REGIONS: ["sa-east-1", "us-east-1"] }))).toEqual([
    "sa-east-1",
    "us-east-1",
  ]);
  expect(defaultSendingRegion(withEnv({ AWS_REGION: "eu-west-1" }))).toBe("eu-west-1");
});

it("puts the Cloudflare lane after the SES regions when SES is the default", () => {
  const e = withEnv({ EMAIL_PROVIDERS: "ses,cloudflare", AWS_REGION: "us-east-1", ...CLOUDFLARE });
  expect(sendingRegions(e)).toEqual(["us-east-1", CLOUDFLARE_REGION]);
  expect(defaultSendingRegion(e)).toBe("us-east-1");
  expect(sesRegions(e)).toEqual(["us-east-1"]);
});

it("leads with the Cloudflare lane when it is the default, and serves no SES region without SES", () => {
  const both = withEnv({ EMAIL_PROVIDERS: ["cloudflare", "ses"], ...CLOUDFLARE });
  expect(sendingRegions(both)).toEqual([CLOUDFLARE_REGION, "us-east-1"]);
  expect(defaultEmailProvider(both)).toBe("cloudflare");
  const only = withEnv({ EMAIL_PROVIDERS: " Cloudflare ", ...CLOUDFLARE });
  expect(sendingRegions(only)).toEqual([CLOUDFLARE_REGION]);
  expect(sesRegions(only)).toEqual([]);
  expect(defaultSendingRegion(only)).toBe(CLOUDFLARE_REGION);
});

it("maps a route to its provider", () => {
  expect(isCloudflareRegion(CLOUDFLARE_REGION)).toBe(true);
  expect(isCloudflareRegion("us-east-1")).toBe(false);
  expect(isCloudflareRegion(undefined)).toBe(false);
  expect(providerForRegion(CLOUDFLARE_REGION)).toBe("cloudflare");
  expect(providerForRegion("sa-east-1")).toBe("ses");
});

it("reads the Cloudflare credentials only as a pair", () => {
  expect(cloudflareCredentials(withEnv(CLOUDFLARE))).toEqual({
    accountId: "acc",
    apiToken: "token",
  });
  expect(cloudflareCredentials(withEnv({ CLOUDFLARE_ACCOUNT_ID: "acc" }))).toBeNull();
});

it("refuses an unknown provider, Cloudflare without credentials and a half credential pair", () => {
  expect(() => assertEnvConsistency(withEnv({ EMAIL_PROVIDERS: ["ses", "sendgrid"] }))).toThrow(
    "EMAIL_PROVIDERS lists sendgrid",
  );
  expect(() => assertEnvConsistency(withEnv({ EMAIL_PROVIDERS: ["cloudflare"] }))).toThrow(
    "requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN",
  );
  expect(() => assertEnvConsistency(withEnv({ CLOUDFLARE_API_TOKEN: "token" }))).toThrow(
    "must be set together",
  );
  expect(() =>
    assertEnvConsistency(withEnv({ EMAIL_PROVIDERS: ["ses", "cloudflare"], ...CLOUDFLARE })),
  ).not.toThrow();
});

it("refuses an events secret that is short or has no Cloudflare provider to serve", () => {
  const secret = "s".repeat(32);
  expect(() => assertEnvConsistency(withEnv({ CLOUDFLARE_EVENTS_SECRET: secret }))).toThrow(
    "does not include cloudflare",
  );
  expect(() =>
    assertEnvConsistency(
      withEnv({
        EMAIL_PROVIDERS: ["cloudflare"],
        ...CLOUDFLARE,
        CLOUDFLARE_EVENTS_SECRET: "short",
      }),
    ),
  ).toThrow("at least 32 characters");
  expect(() =>
    assertEnvConsistency(
      withEnv({ EMAIL_PROVIDERS: ["cloudflare"], ...CLOUDFLARE, CLOUDFLARE_EVENTS_SECRET: secret }),
    ),
  ).not.toThrow();
});

it("delivers account mail through the default provider's credentials", () => {
  const from = { AUTH_EMAIL_FROM: "MillionSend <auth@example.com>" };
  expect(accountMailDeliverable(withEnv({ EMAIL_PROVIDERS: ["cloudflare"], ...from }))).toBe(false);
  expect(
    accountMailDeliverable(withEnv({ EMAIL_PROVIDERS: ["cloudflare"], ...CLOUDFLARE, ...from })),
  ).toBe(true);
  // SES as the default still asks for AWS keys or the opted-in chain.
  expect(accountMailDeliverable(withEnv({ ...CLOUDFLARE, ...from }))).toBe(false);
  process.env.AWS_DEFAULT_CHAIN = "true";
  expect(accountMailDeliverable(withEnv({ ...from }))).toBe(true);
});

describe("the EMAIL_PROVIDERS schema", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** The real env module, validated as a boot would. */
  async function parse(providers: string | undefined, more: Record<string, string> = {}) {
    vi.resetModules();
    vi.stubEnv("SKIP_ENV_VALIDATION", "0");
    vi.stubEnv("DATABASE_URL", "postgres://localhost:5432/millionsend");
    vi.stubEnv("MASTER_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    vi.stubEnv("EMAIL_PROVIDERS", providers);
    for (const [name, value] of Object.entries(more)) vi.stubEnv(name, value);
    return (await import("../src/env.js")).env;
  }

  it("boots on SES alone without it, as a deployment older than the variable does", async () => {
    expect((await parse(undefined)).EMAIL_PROVIDERS).toEqual(["ses"]);
    expect((await parse("")).EMAIL_PROVIDERS).toEqual(["ses"]);
  });

  it("stops a boot whose list names nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(parse(" , ")).rejects.toThrow();
  });

  it("stops a boot that lists cloudflare without its credentials", async () => {
    await expect(parse("ses,cloudflare")).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  });

  it("reads the list, the default first", async () => {
    expect((await parse("ses")).EMAIL_PROVIDERS).toEqual(["ses"]);
    expect((await parse("cloudflare, ses", CLOUDFLARE)).EMAIL_PROVIDERS).toEqual([
      "cloudflare",
      "ses",
    ]);
  });
});
