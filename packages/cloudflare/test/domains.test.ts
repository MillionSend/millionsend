import { describe, expect, it } from "vitest";
import {
  CloudflareZoneNotFoundError,
  getSendingDomainVerification,
  onboardSendingDomain,
  providerRecords,
  removeSendingDomain,
  repairSendingDomainDns,
  verificationFromDnsStatus,
  zoneCandidates,
} from "../src/domains.js";
import { fail, fakeClient, ok } from "./fake-fetch.js";

const DNS = [
  { type: "TXT", name: "cf-bounce._domainkey.mail.example.com", content: "v=DKIM1; p=abc" },
  { type: "MX", name: "cf-bounce.mail", content: "route2.mx.cloudflare.net.", priority: 20 },
  {
    type: "MX",
    name: "cf-bounce.mail.example.com",
    content: "route1.mx.cloudflare.net",
    priority: 10,
  },
  {
    type: "TXT",
    name: "cf-bounce.mail.example.com",
    content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
  },
  { type: "TXT", name: "_dmarc.mail.example.com", content: "v=DMARC1; p=reject;" },
  { type: "CNAME", name: "x.example.com", content: "y" },
];

describe("zoneCandidates", () => {
  it("walks from the domain up to its two last labels", () => {
    expect(zoneCandidates("a.mail.Example.com.")).toEqual([
      "a.mail.example.com",
      "mail.example.com",
      "example.com",
    ]);
  });
});

describe("providerRecords", () => {
  it("names every record in full, groups and orders them, and quotes TXT", () => {
    expect(providerRecords(DNS, "example.com")).toEqual([
      {
        group: "verification",
        type: "TXT",
        name: "cf-bounce._domainkey.mail.example.com",
        value: '"v=DKIM1; p=abc"',
      },
      {
        group: "sending",
        type: "MX",
        name: "cf-bounce.mail.example.com",
        value: "route1.mx.cloudflare.net",
        priority: 10,
      },
      {
        group: "sending",
        type: "MX",
        name: "cf-bounce.mail.example.com",
        value: "route2.mx.cloudflare.net",
        priority: 20,
      },
      {
        group: "sending",
        type: "TXT",
        name: "cf-bounce.mail.example.com",
        value: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
      },
      {
        group: "dmarc",
        type: "TXT",
        name: "_dmarc.mail.example.com",
        value: '"v=DMARC1; p=reject;"',
      },
    ]);
  });
});

describe("onboardSendingDomain", () => {
  const zones = (name: string) =>
    name === "example.com" ? [{ id: "zone1", name: "example.com", status: "active" }] : [];

  it("finds the zone, creates the sending entry and reads its records", async () => {
    const { client, calls } = fakeClient([
      (c) => (c.path === "/zones" ? ok(zones(c.query.name ?? "")) : undefined),
      (c) =>
        c.path === "/zones/zone1/email/sending/subdomains" && c.method === "GET"
          ? ok([], { total_pages: 1 })
          : undefined,
      (c) =>
        c.path === "/zones/zone1/email/sending/subdomains" && c.method === "POST"
          ? ok({
              id: "sub1",
              name: "mail.example.com",
              dkim_selector: "cf-bounce",
              return_path_domain: "cf-bounce.mail.example.com",
              drop_suppressed_recipients: true,
            })
          : undefined,
      (c) => (c.path === "/zones/zone1/email/sending/subdomains/sub1/dns" ? ok(DNS) : undefined),
    ]);
    const onboarded = await onboardSendingDomain(client, "Mail.Example.com");
    expect(onboarded).toMatchObject({
      zoneId: "zone1",
      subdomainId: "sub1",
      zoneName: "example.com",
      dkimSelector: "cf-bounce",
      returnPathLabel: "cf-bounce",
    });
    expect(onboarded.records).toHaveLength(5);
    // Zones are looked up in the token's account only.
    expect(calls[0]?.query).toMatchObject({ name: "mail.example.com", "account.id": "acc123" });
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({
      name: "mail.example.com",
      drop_suppressed_recipients: true,
    });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("adopts a sending entry that already exists, and has it drop suppressed recipients", async () => {
    const { client, calls } = fakeClient([
      (c) => (c.path === "/zones" ? ok(zones(c.query.name ?? "")) : undefined),
      (c) =>
        c.path === "/zones/zone1/email/sending/subdomains" && c.method === "GET"
          ? ok([{ id: "sub9", name: "example.com", drop_suppressed_recipients: false }], {
              total_pages: 1,
            })
          : undefined,
      (c) => (c.method === "PATCH" ? ok({ id: "sub9" }) : undefined),
      (c) => (c.path === "/zones/zone1/email/sending/subdomains/sub9/dns" ? ok([]) : undefined),
    ]);
    const onboarded = await onboardSendingDomain(client, "example.com");
    expect(onboarded.subdomainId).toBe("sub9");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({
      path: "/zones/zone1/email/sending/subdomains/sub9",
      body: { drop_suppressed_recipients: true },
    });
  });

  it("refuses a domain whose zone is not in the account", async () => {
    const { client } = fakeClient([(c) => (c.path === "/zones" ? ok([]) : undefined)]);
    await expect(onboardSendingDomain(client, "nowhere.org")).rejects.toBeInstanceOf(
      CloudflareZoneNotFoundError,
    );
  });
});

describe("verification", () => {
  it("reads ready and unlocked as verified", () => {
    expect(verificationFromDnsStatus({ status: "ready", errors: [] })).toMatchObject({
      dkimStatus: "SUCCESS",
      mailFromStatus: "SUCCESS",
      verifiedForSending: true,
    });
    expect(verificationFromDnsStatus({ status: "unlocked" }).verifiedForSending).toBe(true);
  });

  it("keeps missing records pending, a DKIM conflict temporary and a MAIL FROM one failed", () => {
    expect(
      verificationFromDnsStatus({
        status: "misconfigured",
        errors: [{ code: "mx.missing" }, { code: "dkim.conflict" }],
      }),
    ).toMatchObject({
      dkimStatus: "TEMPORARY_FAILURE",
      mailFromStatus: "PENDING",
      verifiedForSending: false,
    });
    expect(verificationFromDnsStatus({ status: "unconfigured", errors: [] })).toMatchObject({
      dkimStatus: "PENDING",
      mailFromStatus: "PENDING",
    });
  });

  it("asks Cloudflare's live DNS status", async () => {
    const { client, calls } = fakeClient([
      () => ok({ status: "misconfigured", errors: [{ code: "spf.multiple" }], records: [] }),
    ]);
    const verification = await getSendingDomainVerification(client, {
      zoneId: "z",
      subdomainId: "s",
    });
    expect(calls[0]?.path).toBe("/zones/z/email/sending/subdomains/s/dns/status");
    expect(verification).toMatchObject({ mailFromStatus: "FAILED", issues: ["spf.multiple"] });
  });
});

describe("repairSendingDomainDns", () => {
  it("names the records in the way when Cloudflare answers with a conflict", async () => {
    const { client } = fakeClient([
      (c) => (c.method === "POST" ? fail(409, 2040, "conflicting records") : undefined),
      (c) =>
        c.path.endsWith("/dns/status")
          ? ok({ status: "misconfigured", errors: [{ code: "spf.multiple" }] })
          : undefined,
    ]);
    await expect(
      repairSendingDomainDns(client, { zoneId: "z", subdomainId: "s" }),
    ).resolves.toMatchObject({ verifiedForSending: false, issues: ["spf.multiple"] });
  });
});

describe("removeSendingDomain", () => {
  it("reads an entry already gone as done", async () => {
    const { client } = fakeClient([() => fail(404, 2033, "sending subdomain not found")]);
    await expect(removeSendingDomain(client, { zoneId: "z", subdomainId: "s" })).resolves.toBe(
      "absent",
    );
  });
});
