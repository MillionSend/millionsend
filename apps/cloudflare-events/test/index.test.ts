import { verifyBridgeRequest } from "@millionsend/cloudflare/bridge";
import { describe, expect, it } from "vitest";
import {
  deliverBatch,
  type Env,
  handleBatch,
  type QueueBatch,
  retryDelaySeconds,
} from "../src/index.js";

const SECRET = "k".repeat(40);
const ENV: Env = {
  MILLIONSEND_EVENTS_URL: "https://api.example.com/cloudflare/events",
  MILLIONSEND_EVENTS_SECRET: SECRET,
};

function batchOf(bodies: unknown[], attempts = 1) {
  const calls: { ack: number; retry: (number | undefined)[] } = { ack: 0, retry: [] };
  const batch: QueueBatch = {
    queue: "millionsend-email-events",
    messages: bodies.map((body, i) => ({ id: `m${i}`, body, attempts })),
    ackAll: () => {
      calls.ack += 1;
    },
    retryAll: (options) => {
      calls.retry.push(options?.delaySeconds);
    },
  };
  return { batch, calls };
}

function answering(status: number | Error) {
  const requests: { url: string; headers: Headers; body: string }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: String(init?.body),
    });
    if (status instanceof Error) throw status;
    return new Response("{}", { status });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const EVENT = { type: "cf.email.sending.message.delivered", payload: { messageId: "m" } };

describe("deliverBatch", () => {
  it("posts every message body in one request the API can verify", async () => {
    const { batch } = batchOf([EVENT, { ...EVENT, payload: { messageId: "n" } }]);
    const { fetchImpl, requests } = answering(200);
    expect(await deliverBatch(batch, ENV, { fetch: fetchImpl })).toEqual({ ok: true });
    const [req] = requests;
    if (!req) throw new Error("no request");
    expect(req.url).toBe(ENV.MILLIONSEND_EVENTS_URL);
    expect(JSON.parse(req.body)).toEqual({
      events: [EVENT, { ...EVENT, payload: { messageId: "n" } }],
    });
    expect(
      await verifyBridgeRequest({ secret: SECRET, headers: req.headers, body: req.body }),
    ).toEqual({ ok: true });
  });

  it("reports a missing configuration without calling anything", async () => {
    const { batch } = batchOf([EVENT]);
    const { fetchImpl, requests } = answering(200);
    const outcome = await deliverBatch(
      batch,
      { ...ENV, MILLIONSEND_EVENTS_SECRET: "" },
      { fetch: fetchImpl },
    );
    expect(outcome).toEqual({ ok: false, reason: "unconfigured" });
    expect(requests).toEqual([]);
  });
});

describe("handleBatch", () => {
  it("acknowledges the batch once the API took it", async () => {
    const { batch, calls } = batchOf([EVENT]);
    await handleBatch(batch, ENV, { fetch: answering(200).fetchImpl, log: () => {} });
    expect(calls).toEqual({ ack: 1, retry: [] });
  });

  it("retries with backoff when the API refuses or cannot be reached", async () => {
    for (const answer of [500, 401, new TypeError("fetch failed")]) {
      const { batch, calls } = batchOf([EVENT], 3);
      const lines: string[] = [];
      await handleBatch(batch, ENV, {
        fetch: answering(answer).fetchImpl,
        log: (l) => lines.push(l),
      });
      expect(calls).toEqual({ ack: 0, retry: [120] });
      expect(lines).toHaveLength(1);
    }
  });

  it("names the secret mismatch on a 401", async () => {
    const { batch } = batchOf([EVENT]);
    const lines: string[] = [];
    await handleBatch(batch, ENV, { fetch: answering(401).fetchImpl, log: (l) => lines.push(l) });
    expect(lines[0]).toContain("CLOUDFLARE_EVENTS_SECRET");
  });
});

it("backs off from 30 seconds, doubling, up to an hour", () => {
  expect([1, 2, 3, 4, 20].map(retryDelaySeconds)).toEqual([30, 60, 120, 240, 3600]);
});
