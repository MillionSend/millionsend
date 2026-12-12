/**
 * A small client for the Cloudflare v4 API, the part Email Service uses:
 * bearer auth, the `{ success, errors, result }` envelope, and errors that
 * say whether a retry can help. fetch is injected so tests hit no network
 * (mirrors the structural SES clients in @millionsend/ses).
 */

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

/** A read or a domain call that does not answer within this fails rather than hang a request. */
const DEFAULT_TIMEOUT_MS = 15_000;

export interface CloudflareClientOptions {
  accountId: string;
  apiToken: string;
  baseUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
  /** Per-request deadline unless the call passes its own signal. */
  timeoutMs?: number | undefined;
}

export interface CloudflareRequest {
  body?: unknown;
  query?: Record<string, string | number | undefined> | undefined;
  signal?: AbortSignal | undefined;
}

export interface CloudflareResult<T> {
  result: T;
  resultInfo: Record<string, unknown> | null;
}

export interface CloudflareEmailClient {
  readonly accountId: string;
  request<T>(method: string, path: string, init?: CloudflareRequest): Promise<CloudflareResult<T>>;
}

export interface CloudflareErrorDetail {
  code: number;
  message: string;
}

/**
 * How a refusal should be handled: `rejected` never heals (the message or
 * the sender is refused), `throttled` and `quota` are load, `unavailable` is
 * Cloudflare's side and retryable, `error` anything else (auth, not found).
 */
export type CloudflareErrorKind = "rejected" | "throttled" | "quota" | "unavailable" | "error";

export class CloudflareApiError extends Error {
  override readonly name = "CloudflareApiError";
  readonly status: number;
  /** The first error code of the envelope; null when the body carried none. */
  readonly code: number | null;
  readonly errors: CloudflareErrorDetail[];
  readonly kind: CloudflareErrorKind;

  constructor(status: number, errors: CloudflareErrorDetail[], fallback: string) {
    const first = errors[0];
    super(first ? `${first.message} (${first.code})` : fallback);
    this.status = status;
    this.code = first?.code ?? null;
    this.errors = errors;
    this.kind = classifyCloudflareError(status, errors);
  }

  /** Whether any error of the envelope carries this code. */
  has(code: number): boolean {
    return this.errors.some((e) => e.code === code);
  }
}

/** Email Sending's error codes (REST /send, /send_raw and the sending APIs). */
export const CLOUDFLARE_ERROR = {
  notFound: 10000,
  invalidRequestSchema: 10001,
  internal: 10002,
  notImplemented: 10003,
  throttled: 10004,
  upstreamAuth: 10100,
  unauthorized: 10101,
  forbidden: 10102,
  badTokenType: 10103,
  notEntitled: 10105,
  tooBig: 10200,
  noContentLength: 10201,
  invalidEmail: 10202,
  sendingDisabled: 10203,
  senderNotConfigured: 10204,
  recipientSuppressed: 10205,
  sendingNotReady: 10206,
  accountSuspended: 10207,
  recipientPlanRestricted: 10208,
  /** Sending subdomain unknown to the zone (subdomains API). */
  subdomainNotFound: 2033,
} as const;

/**
 * Refusals no retry can fix: the message itself, a sender the account never
 * onboarded, a suspended account, a suppressed recipient, and a recipient a
 * verified-only (sandbox) account may not mail. Auth and entitlement errors
 * are configuration the operator fixes, so they stay retryable, as SES's
 * credential errors are.
 */
const REJECTED_CODES = new Set<number>([
  CLOUDFLARE_ERROR.invalidRequestSchema,
  CLOUDFLARE_ERROR.tooBig,
  CLOUDFLARE_ERROR.noContentLength,
  CLOUDFLARE_ERROR.invalidEmail,
  CLOUDFLARE_ERROR.senderNotConfigured,
  CLOUDFLARE_ERROR.recipientSuppressed,
  CLOUDFLARE_ERROR.accountSuspended,
  CLOUDFLARE_ERROR.recipientPlanRestricted,
]);

/** The daily quota answers 429 like the rate does; its message names it. */
const QUOTA_MESSAGE = /daily|quota/i;

export function classifyCloudflareError(
  status: number,
  errors: readonly CloudflareErrorDetail[],
): CloudflareErrorKind {
  if (errors.some((e) => REJECTED_CODES.has(e.code))) return "rejected";
  if (status === 429 || errors.some((e) => e.code === CLOUDFLARE_ERROR.throttled)) {
    return errors.some((e) => QUOTA_MESSAGE.test(e.message)) ? "quota" : "throttled";
  }
  if (status >= 500) return "unavailable";
  // Not ready yet (409, nothing sent) heals on its own, like a 5xx.
  if (errors.some((e) => e.code === CLOUDFLARE_ERROR.sendingNotReady)) return "unavailable";
  return "error";
}

export function isCloudflareApiError(err: unknown): err is CloudflareApiError {
  return err instanceof CloudflareApiError;
}

/** Cloudflare refused the API token: wrong account, missing permission or revoked. */
export function isCloudflareCredentialError(err: unknown): boolean {
  return isCloudflareApiError(err) && (err.status === 401 || err.status === 403);
}

/** A 404 from Cloudflare: the zone, the sending subdomain or the suppression is gone. */
export function isCloudflareNotFound(err: unknown): boolean {
  return (
    isCloudflareApiError(err) && (err.status === 404 || err.has(CLOUDFLARE_ERROR.subdomainNotFound))
  );
}

interface Envelope<T> {
  success?: boolean;
  errors?: unknown;
  result?: T;
  result_info?: Record<string, unknown> | null;
}

function errorDetails(value: unknown): CloudflareErrorDetail[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((e) => {
    if (e === null || typeof e !== "object") return [];
    const { code, message } = e as { code?: unknown; message?: unknown };
    return [
      {
        code: typeof code === "number" ? code : Number(code) || 0,
        message: typeof message === "string" ? message : "",
      },
    ];
  });
}

export function createCloudflareClient(options: CloudflareClientOptions): CloudflareEmailClient {
  const baseUrl = (options.baseUrl ?? CLOUDFLARE_API_BASE).replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    accountId: options.accountId,
    async request<T>(method: string, path: string, init: CloudflareRequest = {}) {
      const url = new URL(`${baseUrl}${path}`);
      for (const [key, value] of Object.entries(init.query ?? {})) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
      const res = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${options.apiToken}`,
          accept: "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let envelope: Envelope<T> = {};
      try {
        envelope = text ? (JSON.parse(text) as Envelope<T>) : {};
      } catch {
        // A proxy's HTML error page: the status says what happened.
      }
      const errors = errorDetails(envelope.errors);
      if (!res.ok || envelope.success === false) {
        throw new CloudflareApiError(
          res.status,
          errors,
          `Cloudflare API ${method} ${path} answered ${res.status}`,
        );
      }
      return { result: envelope.result as T, resultInfo: envelope.result_info ?? null };
    },
  };
}

/** The account-scoped path every Email Sending call starts with. */
export function accountPath(client: CloudflareEmailClient, rest: string): string {
  return `/accounts/${encodeURIComponent(client.accountId)}${rest}`;
}

/** A Cloudflare domain or send reached a deployment without Cloudflare credentials. */
export class CloudflareNotConfiguredError extends Error {
  override readonly name = "CloudflareNotConfiguredError";
  constructor() {
    super(
      "Cloudflare Email Service is not configured: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN and add cloudflare to EMAIL_PROVIDERS",
    );
  }
}

/** The client, or the error that says how to configure one. */
export function requireCloudflareClient(
  client: CloudflareEmailClient | null | undefined,
): CloudflareEmailClient {
  if (!client) throw new CloudflareNotConfiguredError();
  return client;
}
