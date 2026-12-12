import { accountPath, type CloudflareEmailClient } from "./client.js";

/** GET /email/sending/limits, as Cloudflare reports it. */
export interface CloudflareSendingLimits {
  /** Null when Cloudflare reports no quota. */
  quota: { unit: string; value: number } | null;
  /** `arbitrary` sends anywhere; `verified_only` only to verified destination addresses. */
  recipientMode: string;
  usage: { sent: number; overQuota: boolean; resetsAt: string | null } | null;
}

interface LimitsWire {
  quota?: { unit?: unknown; value?: unknown } | null;
  recipient_mode?: unknown;
  usage?: { sent?: unknown; over_quota?: unknown; resets_at?: unknown } | null;
}

export async function getSendingLimits(
  client: CloudflareEmailClient,
): Promise<CloudflareSendingLimits> {
  const { result } = await client.request<LimitsWire | null>(
    "GET",
    accountPath(client, "/email/sending/limits"),
  );
  const quota = result?.quota;
  const usage = result?.usage;
  return {
    quota:
      quota && typeof quota.value === "number"
        ? { unit: typeof quota.unit === "string" ? quota.unit : "day", value: quota.value }
        : null,
    recipientMode: typeof result?.recipient_mode === "string" ? result.recipient_mode : "unknown",
    usage: usage
      ? {
          sent: typeof usage.sent === "number" ? usage.sent : 0,
          overQuota: usage.over_quota === true,
          resetsAt: typeof usage.resets_at === "string" ? usage.resets_at : null,
        }
      : null,
  };
}

/**
 * The account read in the shape the send controls, the console and the
 * settings page already take from SES GetAccount (structurally
 * SesAccountOverview), so the Cloudflare lane rides the same machinery.
 */
export interface CloudflareAccountOverview {
  sendingEnabled: boolean;
  /** False while the account may mail verified destination addresses only (Cloudflare's sandbox). */
  productionAccess: boolean;
  enforcementStatus: string | null;
  pricingPlan: string | null;
  quota: { max24h: number; sentLast24h: number; maxSendRate: number };
}

/** A quota in messages per day; -1 (unlimited, as SES reports it) when there is none. */
function dailyQuota(quota: CloudflareSendingLimits["quota"]): number {
  if (!quota || quota.value < 0) return -1;
  switch (quota.unit) {
    case "hour":
      return quota.value * 24;
    case "minute":
      return quota.value * 24 * 60;
    default:
      return quota.value;
  }
}

/**
 * Cloudflare's quota resets at a fixed time rather than rolling like SES's,
 * so the day's usage stands in for the last 24 hours: the gate parks at the
 * same margin and the drain releases once the reset frees the window.
 * Cloudflare publishes no send rate; the lane runs at `maxSendRate`.
 */
export function accountOverviewFromLimits(
  limits: CloudflareSendingLimits,
  maxSendRate: number,
): CloudflareAccountOverview {
  return {
    sendingEnabled: true,
    productionAccess: limits.recipientMode === "arbitrary",
    enforcementStatus: null,
    pricingPlan: null,
    quota: {
      max24h: dailyQuota(limits.quota),
      sentLast24h: limits.usage?.sent ?? 0,
      maxSendRate,
    },
  };
}

export async function getCloudflareAccountOverview(
  client: CloudflareEmailClient,
  maxSendRate: number,
): Promise<CloudflareAccountOverview> {
  return accountOverviewFromLimits(await getSendingLimits(client), maxSendRate);
}
