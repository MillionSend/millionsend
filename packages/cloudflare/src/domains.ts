import {
  type CloudflareEmailClient,
  isCloudflareApiError,
  isCloudflareNotFound,
} from "./client.js";

/**
 * Sending domains on Cloudflare Email Service. A domain sends once its zone
 * (which must be on Cloudflare DNS, in the token's account) carries a sending
 * subdomain entry; Cloudflare signs with its own DKIM key under the
 * `cf-bounce` selector and receives bounces at `cf-bounce.<domain>`, so the
 * records are Cloudflare's to name, not ours to generate (unlike SES BYODKIM).
 */

/** The selector and return-path label Cloudflare uses when it reports none. */
export const CLOUDFLARE_DKIM_SELECTOR = "cf-bounce";
export const CLOUDFLARE_RETURN_PATH_LABEL = "cf-bounce";

/** Where a domain lives at Cloudflare, stored on the domain row. */
export interface SendingDomainRef {
  zoneId: string;
  subdomainId: string;
}

/** A record the provider requires, in the DNS checklist's vocabulary (structurally @millionsend/ses DnsRecord). */
export interface ProviderDnsRecord {
  group: "verification" | "sending" | "dmarc";
  type: "MX" | "TXT";
  name: string;
  value: string;
  priority?: number;
}

export interface OnboardedSendingDomain extends SendingDomainRef {
  zoneName: string;
  dkimSelector: string;
  /** Label under the domain that receives bounces (the MAIL FROM). */
  returnPathLabel: string;
  records: ProviderDnsRecord[];
}

/**
 * The token sees no zone that holds the domain. Either the domain is not on
 * the account's Cloudflare DNS, or the token may not read the zone: Cloudflare
 * answers that with an empty list, not a 403, so the two look the same here.
 */
export class CloudflareZoneNotFoundError extends Error {
  override readonly name = "CloudflareZoneNotFoundError";
  constructor(readonly domain: string) {
    super(
      `The Cloudflare API token sees no zone for ${domain}: add the domain to Cloudflare DNS, or give the token Zone Read on its zone`,
    );
  }
}

interface ZoneWire {
  id?: unknown;
  name?: unknown;
  status?: unknown;
}

interface SubdomainWire {
  id?: unknown;
  tag?: unknown;
  name?: unknown;
  enabled?: unknown;
  dkim_selector?: unknown;
  return_path_domain?: unknown;
  drop_suppressed_recipients?: unknown;
}

interface DnsRecordWire {
  type?: unknown;
  name?: unknown;
  content?: unknown;
  priority?: unknown;
}

interface DnsStatusIssueWire {
  code?: unknown;
}

interface DnsStatusWire {
  status?: unknown;
  errors?: DnsStatusIssueWire[] | null;
  records?: DnsRecordWire[] | null;
}

const zonePath = (zoneId: string, rest = "") =>
  `/zones/${encodeURIComponent(zoneId)}/email/sending/subdomains${rest}`;

/** Candidate zone names for a domain, most specific first: a.b.example.com, b.example.com, example.com. */
export function zoneCandidates(domain: string): string[] {
  const labels = domain.toLowerCase().replace(/\.$/, "").split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
  return out;
}

/** The account's zone that holds `domain` (the longest matching zone name), or null. */
export async function findZone(
  client: CloudflareEmailClient,
  domain: string,
): Promise<{ id: string; name: string } | null> {
  for (const name of zoneCandidates(domain)) {
    const { result } = await client.request<ZoneWire[] | null>("GET", "/zones", {
      query: { name, "account.id": client.accountId, per_page: 5 },
    });
    const zone = (result ?? []).find(
      (z) => typeof z.id === "string" && typeof z.name === "string" && z.name === name,
    );
    if (zone) return { id: zone.id as string, name };
  }
  return null;
}

const subdomainId = (s: SubdomainWire): string | null =>
  typeof s.id === "string" ? s.id : typeof s.tag === "string" ? s.tag : null;

async function findSubdomain(
  client: CloudflareEmailClient,
  zoneId: string,
  name: string,
): Promise<SubdomainWire | null> {
  for (let page = 1; page <= 20; page++) {
    const { result, resultInfo } = await client.request<SubdomainWire[] | null>(
      "GET",
      zonePath(zoneId),
      { query: { page, per_page: 50 } },
    );
    const rows = result ?? [];
    const match = rows.find((s) => typeof s.name === "string" && s.name.toLowerCase() === name);
    if (match) return match;
    const totalPages = Number(resultInfo?.total_pages ?? 1);
    if (rows.length === 0 || page >= totalPages) return null;
  }
  return null;
}

/** A name Cloudflare reports relative to the zone (`@`, `cf-bounce`) as a full name. */
function absoluteName(name: string, zoneName: string): string {
  const bare = name.toLowerCase().replace(/\.$/, "");
  if (bare === "@" || bare === "") return zoneName;
  return bare === zoneName || bare.endsWith(`.${zoneName}`) ? bare : `${bare}.${zoneName}`;
}

const quoted = (value: string) => (value.startsWith('"') ? value : `"${value}"`);

/**
 * Cloudflare's desired records as checklist rows: the DKIM key verifies the
 * domain, the return path's MX and SPF enable sending, DMARC is the policy.
 * Only MX and TXT are ever required; anything else is left out.
 */
export function providerRecords(
  wire: readonly DnsRecordWire[],
  zoneName: string,
): ProviderDnsRecord[] {
  const rows = wire.flatMap((r): ProviderDnsRecord[] => {
    if (typeof r.type !== "string" || typeof r.name !== "string") return [];
    if (typeof r.content !== "string") return [];
    const type = r.type.toUpperCase();
    const name = absoluteName(r.name, zoneName);
    if (type === "MX") {
      return [
        {
          group: "sending",
          type: "MX",
          name,
          value: r.content.toLowerCase().replace(/\.$/, ""),
          ...(typeof r.priority === "number" ? { priority: r.priority } : {}),
        },
      ];
    }
    if (type !== "TXT") return [];
    const group = name.startsWith("_dmarc.")
      ? "dmarc"
      : name.includes("._domainkey.")
        ? "verification"
        : "sending";
    return [{ group, type: "TXT", name, value: quoted(r.content) }];
  });
  const order = { verification: 0, sending: 1, dmarc: 2 } as const;
  return rows.sort(
    (a, b) =>
      order[a.group] - order[b.group] ||
      a.type.localeCompare(b.type) ||
      (a.priority ?? 0) - (b.priority ?? 0),
  );
}

export async function getSendingDomainRecords(
  client: CloudflareEmailClient,
  ref: SendingDomainRef,
  zoneName: string,
): Promise<ProviderDnsRecord[]> {
  const { result } = await client.request<DnsRecordWire[] | null>(
    "GET",
    zonePath(ref.zoneId, `/${encodeURIComponent(ref.subdomainId)}/dns`),
  );
  return providerRecords(result ?? [], zoneName);
}

/**
 * Onboards `domain` for sending: finds its zone, adopts the sending entry
 * when one already exists (a create that failed after Cloudflare took it,
 * or a domain onboarded from the dashboard) or creates it, and reads back
 * the records Cloudflare requires. Cloudflare asks for no proof that the
 * caller owns the domain, only that its zone is on the account: whoever may
 * call this may send as any domain there.
 *
 * The entry drops suppressed recipients, as SES does. Cloudflare's default
 * refuses the whole message when one recipient is on its suppression list.
 */
export async function onboardSendingDomain(
  client: CloudflareEmailClient,
  domain: string,
): Promise<OnboardedSendingDomain> {
  const name = domain.toLowerCase();
  const zone = await findZone(client, name);
  if (!zone) throw new CloudflareZoneNotFoundError(name);
  let entry = await findSubdomain(client, zone.id, name);
  let adopted = entry !== null;
  if (!entry) {
    try {
      ({ result: entry } = await client.request<SubdomainWire>("POST", zonePath(zone.id), {
        body: { name, drop_suppressed_recipients: true },
      }));
    } catch (err) {
      // A concurrent create, or one Cloudflare already holds: adopt it.
      if (!isCloudflareApiError(err) || err.status !== 409) throw err;
      entry = await findSubdomain(client, zone.id, name);
      if (!entry) throw err;
      adopted = true;
    }
  }
  const id = entry ? subdomainId(entry) : null;
  if (!entry || !id) throw new Error("Cloudflare created the sending domain but returned no id");
  const ref = { zoneId: zone.id, subdomainId: id };
  if (adopted && entry.drop_suppressed_recipients !== true) {
    await client.request("PATCH", zonePath(zone.id, `/${encodeURIComponent(id)}`), {
      body: { drop_suppressed_recipients: true },
    });
  }
  const returnPath =
    typeof entry.return_path_domain === "string" ? entry.return_path_domain.toLowerCase() : "";
  return {
    ...ref,
    zoneName: zone.name,
    dkimSelector:
      typeof entry.dkim_selector === "string" ? entry.dkim_selector : CLOUDFLARE_DKIM_SELECTOR,
    returnPathLabel: returnPath.endsWith(`.${name}`)
      ? returnPath.slice(0, -(name.length + 1))
      : CLOUDFLARE_RETURN_PATH_LABEL,
    records: await getSendingDomainRecords(client, ref, zone.name),
  };
}

/** SES's identity vocabulary, which the stored domain status and the checklist speak. */
export type CloudflareRecordStatus = "PENDING" | "SUCCESS" | "FAILED" | "TEMPORARY_FAILURE";

export interface CloudflareDomainVerification {
  dkimStatus: CloudflareRecordStatus;
  mailFromStatus: CloudflareRecordStatus;
  verifiedForSending: boolean;
  /** Cloudflare's aggregate: ready, unconfigured, unlocked or misconfigured. */
  status: string;
  /** The issue codes Cloudflare reported (mx.missing, dkim.conflict, …). */
  issues: string[];
}

const DKIM_ISSUES = /^(dkim|domainkey)\./;
const MAIL_FROM_ISSUES = /^(mx|spf)\./;

/** Missing records may still be propagating; anything else (`broken`) needs someone to fix the zone. */
function statusFor(
  issues: string[],
  pattern: RegExp,
  ready: boolean,
  broken: CloudflareRecordStatus,
): CloudflareRecordStatus {
  const own = issues.filter((code) => pattern.test(code));
  if (own.length === 0) return ready ? "SUCCESS" : "PENDING";
  return own.every((code) => code.endsWith(".missing")) ? "PENDING" : broken;
}

/**
 * Cloudflare's live diff of the domain's sending records against its zone,
 * mapped onto the DKIM and MAIL FROM statuses SES reports for an identity.
 * `unlocked` has every record right with a lock cleared: it sends.
 *
 * A DKIM conflict is temporary: FAILED is SES's final word on an identity,
 * and a domain stored as failed is never re-checked, while this one heals as
 * soon as the zone is fixed.
 */
export function verificationFromDnsStatus(
  wire: DnsStatusWire | null,
): CloudflareDomainVerification {
  const status = typeof wire?.status === "string" ? wire.status : "unconfigured";
  const issues = (wire?.errors ?? []).flatMap((e) => (typeof e.code === "string" ? [e.code] : []));
  const ready = status === "ready" || status === "unlocked";
  const dkimStatus = statusFor(issues, DKIM_ISSUES, ready, "TEMPORARY_FAILURE");
  const mailFromStatus = statusFor(issues, MAIL_FROM_ISSUES, ready, "FAILED");
  return {
    dkimStatus,
    mailFromStatus,
    verifiedForSending: ready && dkimStatus === "SUCCESS" && mailFromStatus === "SUCCESS",
    status,
    issues,
  };
}

export async function getSendingDomainVerification(
  client: CloudflareEmailClient,
  ref: SendingDomainRef,
): Promise<CloudflareDomainVerification> {
  const { result } = await client.request<DnsStatusWire | null>(
    "GET",
    zonePath(ref.zoneId, `/${encodeURIComponent(ref.subdomainId)}/dns/status`),
  );
  return verificationFromDnsStatus(result);
}

/**
 * Has Cloudflare write the missing sending records into the zone (and lock
 * them). Records that conflict (a foreign MX, two SPF records) need a person:
 * Cloudflare answers 409, and its status then names them in `issues`.
 */
export async function repairSendingDomainDns(
  client: CloudflareEmailClient,
  ref: SendingDomainRef,
): Promise<CloudflareDomainVerification> {
  try {
    const { result } = await client.request<DnsStatusWire | null>(
      "POST",
      zonePath(ref.zoneId, `/${encodeURIComponent(ref.subdomainId)}/dns`),
    );
    return verificationFromDnsStatus(result);
  } catch (err) {
    if (!isCloudflareApiError(err) || err.status !== 409) throw err;
    return getSendingDomainVerification(client, ref);
  }
}

/** Stops sending for the domain and removes its sending records; one already gone reads as done. */
export async function removeSendingDomain(
  client: CloudflareEmailClient,
  ref: SendingDomainRef,
): Promise<"removed" | "absent"> {
  try {
    await client.request("DELETE", zonePath(ref.zoneId, `/${encodeURIComponent(ref.subdomainId)}`));
    return "removed";
  } catch (err) {
    if (isCloudflareNotFound(err)) return "absent";
    throw err;
  }
}

/**
 * Whether a failed domain call means the domain's sending entry (or its
 * whole zone) no longer exists: the counterpart of SES's NotFoundException
 * for an identity deleted outside the app.
 */
export function isSendingDomainGone(err: unknown): boolean {
  return isCloudflareNotFound(err) || err instanceof SendingDomainUnrecordedError;
}

/** The handles a Cloudflare domain row carries (domains.cloudflare_zone_id, cloudflare_subdomain_id). */
export interface CloudflareDomainColumns {
  cloudflareZoneId: string | null;
  cloudflareSubdomainId: string | null;
}

/** The row's sending entry, or null when it never recorded one. */
export function sendingDomainRef(row: CloudflareDomainColumns): SendingDomainRef | null {
  return row.cloudflareZoneId && row.cloudflareSubdomainId
    ? { zoneId: row.cloudflareZoneId, subdomainId: row.cloudflareSubdomainId }
    : null;
}

/** A Cloudflare row without its handles: nothing at Cloudflare can be asked about it. */
export class SendingDomainUnrecordedError extends Error {
  override readonly name = "SendingDomainUnrecordedError";
  constructor(readonly domain: string) {
    super(`${domain} has no Cloudflare sending entry recorded`);
  }
}

/**
 * The domain's identity status from Cloudflare, in the shape the shared
 * verification (@millionsend/ses computeDomainVerification's
 * VerificationSource) reads, and the records as Cloudflare names them now.
 */
export function cloudflareVerificationSource(
  client: CloudflareEmailClient,
  row: CloudflareDomainColumns & { name: string },
): {
  verification(): Promise<{
    dkimStatus: CloudflareRecordStatus;
    mailFromStatus: CloudflareRecordStatus;
    verifiedForSending: boolean;
  }>;
  records(): Promise<ProviderDnsRecord[]>;
} {
  const recorded = () => {
    const ref = sendingDomainRef(row);
    if (!ref) throw new SendingDomainUnrecordedError(row.name);
    return ref;
  };
  return {
    verification: async () => getSendingDomainVerification(client, recorded()),
    records: async () => currentRecords(client, recorded(), row.name),
  };
}

/** The domain's required records as Cloudflare names them now, in full names. */
async function currentRecords(
  client: CloudflareEmailClient,
  ref: SendingDomainRef,
  domain: string,
): Promise<ProviderDnsRecord[]> {
  const { result: zone } = await client.request<ZoneWire | null>(
    "GET",
    `/zones/${encodeURIComponent(ref.zoneId)}`,
  );
  return getSendingDomainRecords(client, ref, typeof zone?.name === "string" ? zone.name : domain);
}

/** The domains-row columns an onboarded sending domain fills (no BYODKIM key: Cloudflare signs). */
export function onboardedDomainColumns(onboarded: OnboardedSendingDomain): {
  cloudflareZoneId: string;
  cloudflareSubdomainId: string;
  providerRecords: ProviderDnsRecord[];
  dkimSelector: string;
  dkimPublicKey: null;
  mailFromSubdomain: string;
} {
  return {
    cloudflareZoneId: onboarded.zoneId,
    cloudflareSubdomainId: onboarded.subdomainId,
    providerRecords: onboarded.records,
    dkimSelector: onboarded.dkimSelector,
    dkimPublicKey: null,
    mailFromSubdomain: onboarded.returnPathLabel,
  };
}

/** Stops sending for the row's domain at Cloudflare; a row that never recorded an entry has none to remove. */
export async function removeSendingDomainFor(
  client: CloudflareEmailClient,
  row: CloudflareDomainColumns,
): Promise<"removed" | "absent"> {
  const ref = sendingDomainRef(row);
  return ref ? removeSendingDomain(client, ref) : "absent";
}

/**
 * Asks Cloudflare to write the domain's missing sending records into its
 * zone (the zone is on Cloudflare DNS by construction), then reads back the
 * status and the records as Cloudflare now names them, so a row whose
 * records changed at Cloudflare is brought up to date.
 */
export async function configureSendingDomainDns(
  client: CloudflareEmailClient,
  row: CloudflareDomainColumns & { name: string },
): Promise<{ verification: CloudflareDomainVerification; records: ProviderDnsRecord[] }> {
  const ref = sendingDomainRef(row);
  if (!ref) throw new SendingDomainUnrecordedError(row.name);
  const verification = await repairSendingDomainDns(client, ref);
  return { verification, records: await currentRecords(client, ref, row.name) };
}
