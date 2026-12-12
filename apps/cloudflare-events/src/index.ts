import { type BridgeBatch, signBridgeRequest } from "@millionsend/cloudflare/bridge";

/**
 * The events Worker: a Cloudflare Queues consumer for Email Service's event
 * subscription. Each batch is posted to MillionSend's API as one signed
 * request (Standard Webhooks style, the shared CLOUDFLARE_EVENTS_SECRET), and
 * acknowledged only once the API has taken it; anything else is retried with
 * backoff and, past the queue's max_retries, kept on the dead letter queue.
 *
 * The Queues types are restated here rather than pulled from
 * @cloudflare/workers-types: only these few members are used.
 */

export interface Env {
  /** https://<api-host>/cloudflare/events */
  MILLIONSEND_EVENTS_URL: string;
  /** Same value as the API's CLOUDFLARE_EVENTS_SECRET (`wrangler secret put`). */
  MILLIONSEND_EVENTS_SECRET: string;
}

interface RetryOptions {
  delaySeconds?: number;
}

export interface QueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
}

export interface QueueBatch {
  readonly queue: string;
  readonly messages: readonly QueueMessage[];
  ackAll(): void;
  retryAll(options?: RetryOptions): void;
}

/** How long one delivery may take before the batch is retried. */
const DELIVERY_TIMEOUT_MS = 30_000;
/** Backoff ceiling between attempts: an hour. */
const MAX_DELAY_SECONDS = 3_600;

/** 30s, 60s, 120s… doubling per attempt, capped at an hour. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(MAX_DELAY_SECONDS, 30 * 2 ** Math.max(0, attempts - 1));
}

export type DeliveryOutcome =
  | { ok: true }
  | { ok: false; reason: "unconfigured" | "network" | "refused"; status?: number };

/** Posts the batch's events to the API, signed. */
export async function deliverBatch(
  batch: QueueBatch,
  env: Env,
  deps: { fetch?: typeof fetch; now?: Date; id?: string } = {},
): Promise<DeliveryOutcome> {
  if (!env.MILLIONSEND_EVENTS_URL || !env.MILLIONSEND_EVENTS_SECRET) {
    return { ok: false, reason: "unconfigured" };
  }
  const payload: BridgeBatch = { events: batch.messages.map((m) => m.body) };
  const body = JSON.stringify(payload);
  const headers = await signBridgeRequest({
    secret: env.MILLIONSEND_EVENTS_SECRET,
    id: deps.id ?? crypto.randomUUID(),
    body,
    ...(deps.now ? { now: deps.now } : {}),
  });
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(env.MILLIONSEND_EVENTS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  // The body is not needed; drain it so the connection is released.
  await res.body?.cancel().catch(() => {});
  return res.ok ? { ok: true } : { ok: false, reason: "refused", status: res.status };
}

export async function handleBatch(
  batch: QueueBatch,
  env: Env,
  deps: { fetch?: typeof fetch; log?: (line: string) => void } = {},
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.error(line));
  if (batch.messages.length === 0) return;
  const outcome = await deliverBatch(batch, env, deps.fetch ? { fetch: deps.fetch } : {});
  if (outcome.ok) {
    batch.ackAll();
    return;
  }
  const attempts = Math.max(...batch.messages.map((m) => m.attempts));
  if (outcome.reason === "unconfigured") {
    log("millionsend-email-events: set MILLIONSEND_EVENTS_URL and MILLIONSEND_EVENTS_SECRET");
  } else if (outcome.status === 401) {
    log(
      "millionsend-email-events: the API rejected the signature; MILLIONSEND_EVENTS_SECRET must equal the API's CLOUDFLARE_EVENTS_SECRET",
    );
  } else if (outcome.status === 404) {
    log(
      "millionsend-email-events: the API has no /cloudflare/events; set CLOUDFLARE_EVENTS_SECRET on the API and check MILLIONSEND_EVENTS_URL",
    );
  } else {
    log(
      `millionsend-email-events: delivery failed (${outcome.reason}${outcome.status ? ` ${outcome.status}` : ""}); retrying`,
    );
  }
  batch.retryAll({ delaySeconds: retryDelaySeconds(attempts) });
}

export default {
  async queue(batch: QueueBatch, env: Env): Promise<void> {
    await handleBatch(batch, env);
  },
};
