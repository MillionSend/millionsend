import { describe, expect, it, vi } from "vitest";
import type { DnsResolver } from "../src/dns-check.js";
import { checkReceivingMx, receivingDnsRecord, receivingDnsRecords } from "../src/receiving-dns.js";

const MX_HOST = "mx.millionsend-dns.com";

function resolver(resolveMx: DnsResolver["resolveMx"]): DnsResolver {
  return { resolveTxt: async () => [], resolveCname: async () => [], resolveMx };
}

describe("receiving DNS record", () => {
  it("is an MX at the domain's own name, priority 10", () => {
    expect(receivingDnsRecord("inbound.acme.test", MX_HOST)).toEqual({
      type: "MX",
      name: "inbound.acme.test",
      value: MX_HOST,
      priority: 10,
    });
  });

  it("adds the wildcard while the domain takes its subdomains, and nothing while receiving is off", () => {
    const names = (receivingEnabled: boolean, receivingSubdomains: boolean, host?: string) =>
      receivingDnsRecords({ name: "example.com", receivingEnabled, receivingSubdomains }, host).map(
        (r) => r.name,
      );
    expect(names(true, false, MX_HOST)).toEqual(["example.com"]);
    expect(names(true, true, MX_HOST)).toEqual(["example.com", "*.example.com"]);
    expect(names(false, true, MX_HOST)).toEqual([]);
    expect(names(true, true)).toEqual([]);
  });

  it("checks a wildcard through a random name under it: missing, wrong or found", async () => {
    const answers = vi.fn<DnsResolver["resolveMx"]>();
    const check = () => checkReceivingMx("*.example.com", MX_HOST, resolver(answers));
    answers.mockResolvedValueOnce([]);
    expect(await check()).toEqual({ status: "missing" });
    answers.mockResolvedValueOnce([{ priority: 10, exchange: "mx.elsewhere.example" }]);
    expect(await check()).toEqual({ status: "mismatch", found: "10 mx.elsewhere.example" });
    answers.mockResolvedValueOnce([{ priority: 10, exchange: MX_HOST }]);
    expect(await check()).toEqual({ status: "found" });
    const asked = answers.mock.calls.map(([name]) => name);
    for (const name of asked) expect(name).toMatch(/^[a-z0-9-]+\.example\.com$/);
    expect(new Set(asked).size).toBe(3);
  });

  it("reads found only when our host is among the lowest-preference MX hosts", async () => {
    const at = (rows: { priority: number; exchange: string }[]) =>
      checkReceivingMx(
        "inbound.acme.test",
        MX_HOST,
        resolver(async () => rows),
      );
    expect(await at([{ priority: 10, exchange: "MX.millionsend-dns.com." }])).toEqual({
      status: "found",
    });
    // Any priority works while it is the lowest, ties included.
    expect(
      await at([
        { priority: 5, exchange: MX_HOST },
        { priority: 5, exchange: "backup.example.net" },
      ]),
    ).toEqual({ status: "found" });
    expect(
      await at([
        { priority: 20, exchange: MX_HOST },
        { priority: 10, exchange: "aspmx.l.google.com." },
      ]),
    ).toEqual({ status: "mismatch", found: "10 aspmx.l.google.com\n20 mx.millionsend-dns.com" });
    expect(await at([])).toEqual({ status: "missing" });
    // A null MX takes no mail anywhere: nothing to move, so it reads as no MX.
    expect(await at([{ priority: 0, exchange: "" }])).toEqual({ status: "missing" });
    expect(await at([{ priority: 0, exchange: "." }])).toEqual({ status: "missing" });
  });

  it("tells a conclusive absence from a lookup that failed", async () => {
    const failing = (code: string) =>
      checkReceivingMx(
        "inbound.acme.test",
        MX_HOST,
        resolver(async () => {
          throw Object.assign(new Error(code), { code });
        }),
      );
    expect(await failing("ENOTFOUND")).toEqual({ status: "missing" });
    expect(await failing("ESERVFAIL")).toEqual({ status: "unknown" });
  });
});
