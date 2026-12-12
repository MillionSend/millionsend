import type { OpenAPIHono } from "@hono/zod-openapi";
import { type KeyedProviderEvent, parseCloudflareEvent } from "@millionsend/cloudflare";
import { verifyBridgeRequest } from "@millionsend/cloudflare/bridge";
import { type Env, errorBody } from "../app.js";

/** Cloudflare Email Service events, relayed by the events Worker (apps/cloudflare-events). */
export interface CloudflareEventsDeps {
  /** CLOUDFLARE_EVENTS_SECRET: the Worker signs each batch with it. */
  secret: string;
  /** The account the deployment sends from: events naming another are dropped. */
  accountId: string;
  /** Queues the normalized events on the ses.event job, deduped by their keys. */
  enqueueProviderEvents: (events: KeyedProviderEvent[]) => Promise<void>;
}

export const CLOUDFLARE_EVENTS_PATH = "/cloudflare/events";

/** A batch is at most a queue batch (100 messages); this leaves room. */
const MAX_BATCH_EVENTS = 500;

/**
 * POST /cloudflare/events: the events Worker's delivery. No API key: the
 * signature over the body with the shared secret is the authentication,
 * checked before anything in the body is read. Events that do not parse,
 * or come from another account, are acknowledged and dropped — a retry
 * would never make them readable. The Worker retries any other answer, a
 * refusal included (a wrong secret is fixed on either side), until the
 * queue's max_retries moves the batch to the dead letter queue.
 */
export function registerCloudflareEventsRoute(
  app: OpenAPIHono<Env>,
  deps: CloudflareEventsDeps,
): void {
  app.post(CLOUDFLARE_EVENTS_PATH, async (c) => {
    const body = await c.req.text();
    const verdict = await verifyBridgeRequest({
      secret: deps.secret,
      headers: { get: (name) => c.req.header(name) },
      body,
    });
    if (!verdict.ok) {
      console.warn(`cloudflare/events: batch rejected (${verdict.reason})`);
      return c.json(errorBody(401, "unauthorized", "Signature rejected"), 401);
    }
    let batch: unknown;
    try {
      batch = JSON.parse(body);
    } catch {
      return c.json(errorBody(400, "invalid_payload", "Body must be JSON"), 400);
    }
    const raw = (batch as { events?: unknown } | null)?.events;
    if (!Array.isArray(raw) || raw.length > MAX_BATCH_EVENTS) {
      return c.json(
        errorBody(
          400,
          "invalid_payload",
          `Body must be {"events": [...]} with at most ${MAX_BATCH_EVENTS}`,
        ),
        400,
      );
    }
    const events: KeyedProviderEvent[] = [];
    let dropped = 0;
    for (const item of raw) {
      const parsed = parseCloudflareEvent(item, { accountId: deps.accountId });
      if (parsed) events.push(parsed);
      else dropped += 1;
    }
    if (dropped > 0) {
      console.warn(
        `cloudflare/events: dropped=${dropped} of ${raw.length} (unknown type or account)`,
      );
    }
    if (events.length > 0) await deps.enqueueProviderEvents(events);
    return c.json({ ok: true, accepted: events.length, dropped }, 200);
  });
}
