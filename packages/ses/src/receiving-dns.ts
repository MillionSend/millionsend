import { randomBytes } from "node:crypto";
import { normalizeHostname } from "@millionsend/core/org-domain";
import {
  DNS_TIMEOUT_MS,
  type DnsResolver,
  dnsErrorStatus,
  type LiveDnsCheck,
  withTimeout,
} from "./dns-check.js";

/** The priority the Receiving record asks for (Resend's value). */
export const RECEIVING_MX_PRIORITY = 10;

/**
 * The record a receiving domain publishes: an MX at the domain's own name
 * pointing at RECEIVING_MX_HOST. Shown beside the sending records but never
 * part of the sending status.
 */
export function receivingDnsRecord(
  domainName: string,
  mxHost: string,
): { type: "MX"; name: string; value: string; priority: number } {
  return { type: "MX", name: domainName, value: mxHost, priority: RECEIVING_MX_PRIORITY };
}

/**
 * Every record a receiving domain publishes, its own MX first; with
 * receiving_subdomains on, one more at the wildcard, which answers for every
 * name under the domain that has no record of its own.
 */
export function receivingDnsRecords(
  domain: { name: string; receivingEnabled: boolean; receivingSubdomains: boolean },
  mxHost: string | null | undefined,
): ReturnType<typeof receivingDnsRecord>[] {
  if (!mxHost || !domain.receivingEnabled) return [];
  const names = [domain.name, ...(domain.receivingSubdomains ? [`*.${domain.name}`] : [])];
  return names.map((name) => receivingDnsRecord(name, mxHost));
}

/**
 * Live check of the Receiving record. `found` only when RECEIVING_MX_HOST is
 * among the domain's lowest-preference MX hosts: senders try those first, so
 * a lower-numbered MX elsewhere means mail never reaches ours. The priority
 * value itself is advice, not a requirement. On `mismatch`, `found` lists
 * what the name publishes instead, one "priority host" per line. A wildcard
 * is read through a random name under it: what senders to a new subdomain
 * get, which asking for the literal "*" label would not show.
 */
export async function checkReceivingMx(
  domainName: string,
  mxHost: string,
  resolver: DnsResolver,
): Promise<LiveDnsCheck> {
  const host = domainName.replace(/^\*/, () => `ms-check-${randomBytes(6).toString("hex")}`);
  try {
    // A null MX ("0 .", RFC 7505) says the name takes no mail: it counts as none.
    const rows = (await withTimeout(resolver.resolveMx(host), DNS_TIMEOUT_MS)).filter(
      (r) => normalizeHostname(r.exchange) !== "",
    );
    if (rows.length === 0) return { status: "missing" };
    const want = normalizeHostname(mxHost);
    const lowest = Math.min(...rows.map((r) => r.priority));
    if (rows.some((r) => r.priority === lowest && normalizeHostname(r.exchange) === want)) {
      return { status: "found" };
    }
    return {
      status: "mismatch",
      found: [...rows]
        .sort((a, b) => a.priority - b.priority)
        .map((r) => `${r.priority} ${normalizeHostname(r.exchange)}`)
        .join("\n"),
    };
  } catch (err) {
    // Never throws: NXDOMAIN/NODATA read missing, anything else unknown.
    return { status: dnsErrorStatus(err) };
  }
}
