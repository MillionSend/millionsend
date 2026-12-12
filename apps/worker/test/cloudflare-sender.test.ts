import { createCloudflareClient, type KeyedProviderEvent } from "@millionsend/cloudflare";
import { describe, expect, it } from "vitest";
import { createCloudflareSender } from "../src/cloudflare-sender.js";
import type { SesSender } from "../src/handlers/send-email.js";
import { createProviderSender } from "../src/provider-sender.js";

type Answer = { status: number; body: unknown } | Error;

function clientAnswering(answer: Answer | ((body: unknown) => Answer)) {
  const bodies: unknown[] = [];
  const client = createCloudflareClient({
    accountId: "acc",
    apiToken: "token",
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      bodies.push(body);
      const a = typeof answer === "function" ? answer(body) : answer;
      if (a instanceof Error) throw a;
      return new Response(JSON.stringify(a.body), { status: a.status });
    }) as typeof fetch,
  });
  return { client, bodies };
}

const accepted = (result: Record<string, unknown>) => ({
  status: 200,
  body: { success: true, errors: [], messages: [], result },
});

const SEND = {
  raw: Buffer.from("Subject: hi\r\n\r\nbody"),
  emailId: "11111111-1111-4111-8111-111111111111",
  from: "Acme <news@acme.dev>",
  to: ["A <a@example.org>"],
  cc: ["b@example.org"],
  bcc: ["c@example.org"],
  region: "cloudflare",
};

describe("createCloudflareSender", () => {
  it("sends the built MIME with the stored envelope and the From's bare address", async () => {
    const { client, bodies } = clientAnswering(
      accepted({ message_id: "<m1@acme.dev>", queued: ["a@example.org"] }),
    );
    const sender = createCloudflareSender({ client });
    await expect(sender.sendRaw(SEND)).resolves.toEqual({ messageId: "m1@acme.dev" });
    expect(bodies[0]).toEqual({
      from: "news@acme.dev",
      recipients: ["a@example.org", "b@example.org", "c@example.org"],
      mime_message: "Subject: hi\r\n\r\nbody",
    });
  });

  it("hands the send's own outcomes on as events that carry the email id", async () => {
    const { client } = clientAnswering(
      accepted({
        message_id: "m2",
        delivered: ["a@example.org"],
        permanent_bounces: ["b@example.org"],
      }),
    );
    const seen: KeyedProviderEvent[] = [];
    const sender = createCloudflareSender({
      client,
      onEvents: async (events) => {
        seen.push(...events);
      },
    });
    await sender.sendRaw(SEND);
    expect(seen.map((e) => [e.event.eventType, e.event.emailId, e.event.sesMessageId])).toEqual([
      ["Delivery", SEND.emailId, "m2"],
      ["Bounce", SEND.emailId, "m2"],
    ]);
  });

  it("keeps the send when queuing its outcomes fails", async () => {
    const { client } = clientAnswering(
      accepted({ message_id: "m3", delivered: ["a@example.org"] }),
    );
    const sender = createCloudflareSender({
      client,
      onEvents: async () => {
        throw new Error("queue down");
      },
    });
    await expect(sender.sendRaw(SEND)).resolves.toEqual({ messageId: "m3" });
  });

  it("passes Cloudflare's own refusal through", async () => {
    const { client } = clientAnswering({
      status: 403,
      body: { success: false, errors: [{ code: 10204, message: "sender_not_configured" }] },
    });
    const err = await createCloudflareSender({ client })
      .sendRaw(SEND)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "CloudflareApiError", kind: "rejected", code: 10204 });
  });

  it("keeps a refused connection retryable, but a request cut off mid-flight may have been sent", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    const notSent = await createCloudflareSender({ client: clientAnswering(refused).client })
      .sendRaw(SEND)
      .catch((e: unknown) => e);
    expect((notSent as Error).name).toBe("TypeError");
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    const maybeSent = await createCloudflareSender({ client: clientAnswering(reset).client })
      .sendRaw(SEND)
      .catch((e: unknown) => e);
    expect((maybeSent as Error).name).toBe("AbortError");
  });

  it("holds the claim on a gateway's 5xx, which says nothing of the send behind it", async () => {
    const sendAgainst = (answer: Answer) =>
      createCloudflareSender({ client: clientAnswering(answer).client })
        .sendRaw(SEND)
        .catch((e: unknown) => e);
    expect(await sendAgainst({ status: 504, body: "<html>" })).toMatchObject({
      name: "AbortError",
    });
    const own = { success: false, errors: [{ code: 10002, message: "internal" }] };
    expect(await sendAgainst({ status: 500, body: own })).toMatchObject({
      name: "CloudflareApiError",
      kind: "unavailable",
    });
  });

  it("refuses a send without a sender or recipients before calling Cloudflare", async () => {
    const { client, bodies } = clientAnswering(accepted({ message_id: "x" }));
    const sender = createCloudflareSender({ client });
    await expect(sender.sendRaw({ ...SEND, from: undefined as unknown as string })).rejects.toThrow(
      "no envelope sender",
    );
    await expect(sender.sendRaw({ ...SEND, to: [], cc: null, bcc: null })).rejects.toThrow(
      "no envelope recipients",
    );
    expect(bodies).toHaveLength(0);
  });
});

describe("createProviderSender", () => {
  const recording = (name: string, calls: string[]): SesSender => ({
    async sendRaw(params) {
      calls.push(`${name}:${params.region}`);
      return { messageId: name };
    },
  });

  it("routes Cloudflare's lane to Cloudflare and every other route to SES", async () => {
    const calls: string[] = [];
    const sender = createProviderSender({
      defaultRegion: "us-east-1",
      ses: recording("ses", calls),
      cloudflare: recording("cf", calls),
    });
    await sender.sendRaw({ ...SEND, region: "cloudflare" });
    await sender.sendRaw({ ...SEND, region: "sa-east-1" });
    const { region: _, ...noRegion } = SEND;
    await sender.sendRaw(noRegion);
    expect(calls).toEqual(["cf:cloudflare", "ses:sa-east-1", "ses:us-east-1"]);
  });

  it("sends domain-less mail through Cloudflare when it is the default route", async () => {
    const calls: string[] = [];
    const sender = createProviderSender({
      defaultRegion: "cloudflare",
      ses: recording("ses", calls),
      cloudflare: recording("cf", calls),
    });
    const { region: _, ...noRegion } = SEND;
    await sender.sendRaw(noRegion);
    expect(calls).toEqual(["cf:undefined"]);
  });

  it("fails a Cloudflare send retryably while Cloudflare is not configured", async () => {
    const sender = createProviderSender({
      defaultRegion: "us-east-1",
      ses: recording("ses", []),
    });
    await expect(sender.sendRaw(SEND)).rejects.toThrow("Cloudflare sending is not configured");
  });
});
