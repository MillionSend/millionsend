import { describe, expect, it } from "vitest";
import { CloudflareApiError, classifyCloudflareError } from "../src/client.js";
import { cloudflareAddress, sendRawEmail, sendSimpleEmail } from "../src/send.js";
import { fail, fakeClient, ok } from "./fake-fetch.js";

describe("sendRawEmail", () => {
  it("posts the MIME with the caller's envelope and reads the outcome lists", async () => {
    const { client, calls } = fakeClient([
      (c) =>
        c.path === "/accounts/acc123/email/sending/send_raw"
          ? ok({
              message_id: "msg-1",
              delivered: ["a@example.com"],
              permanent_bounces: [{ email: "b@example.com" }],
              queued: ["c@example.com"],
              suppressed_recipients: [],
            })
          : undefined,
    ]);
    const result = await sendRawEmail(client, {
      from: "news@send.example.org",
      recipients: ["a@example.com", "b@example.com", "c@example.com"],
      mime: Buffer.from("From: news@send.example.org\r\n\r\nhi"),
    });
    expect(result).toEqual({
      messageId: "msg-1",
      delivered: ["a@example.com"],
      permanentBounces: ["b@example.com"],
      queued: ["c@example.com"],
      suppressed: [],
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      authorization: "Bearer token",
      body: {
        from: "news@send.example.org",
        recipients: ["a@example.com", "b@example.com", "c@example.com"],
        mime_message: "From: news@send.example.org\r\n\r\nhi",
      },
    });
  });

  it("refuses to send with no envelope recipients", async () => {
    const { client, calls } = fakeClient([]);
    await expect(
      sendRawEmail(client, { from: "a@x.org", recipients: [], mime: "" }),
    ).rejects.toThrow("no envelope recipients");
    expect(calls).toHaveLength(0);
  });

  it("throws a classified error on a refusal", async () => {
    const { client } = fakeClient([
      () => fail(403, 10204, "email.sending.error.email.sender_not_configured"),
    ]);
    const err = await sendRawEmail(client, {
      from: "a@x.org",
      recipients: ["b@y.org"],
      mime: "x",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloudflareApiError);
    expect(err).toMatchObject({ status: 403, code: 10204, kind: "rejected" });
  });

  it("fails an accept without a message id", async () => {
    const { client } = fakeClient([() => ok({ delivered: [] })]);
    await expect(
      sendRawEmail(client, { from: "a@x.org", recipients: ["b@y.org"], mime: "x" }),
    ).rejects.toThrow("no message_id");
  });
});

describe("classifyCloudflareError", () => {
  it("sorts refusals into what a retry can and cannot fix", () => {
    expect(classifyCloudflareError(400, [{ code: 10202, message: "invalid" }])).toBe("rejected");
    expect(classifyCloudflareError(400, [{ code: 10205, message: "suppressed" }])).toBe("rejected");
    expect(classifyCloudflareError(429, [{ code: 10004, message: "throttled" }])).toBe("throttled");
    expect(classifyCloudflareError(429, [{ code: 10004, message: "Daily limit exceeded" }])).toBe(
      "quota",
    );
    expect(classifyCloudflareError(503, [{ code: 10100, message: "upstream" }])).toBe(
      "unavailable",
    );
    expect(classifyCloudflareError(409, [{ code: 10206, message: "not ready" }])).toBe(
      "unavailable",
    );
    expect(classifyCloudflareError(401, [{ code: 10101, message: "unauthorized" }])).toBe("error");
  });
});

describe("sendSimpleEmail", () => {
  it("splits a display-name sender into Cloudflare's address object", async () => {
    const { client, calls } = fakeClient([() => ok({ message_id: "m" })]);
    await sendSimpleEmail(client, {
      from: "MillionSend <auth@example.com>",
      to: "user@example.org",
      subject: "Reset",
      html: "<p>hi</p>",
      text: "hi",
    });
    expect(calls[0]?.path).toBe("/accounts/acc123/email/sending/send");
    expect(calls[0]?.body).toMatchObject({
      from: { address: "auth@example.com", name: "MillionSend" },
      to: "user@example.org",
    });
  });

  it("keeps a bare address a string", () => {
    expect(cloudflareAddress("auth@example.com")).toBe("auth@example.com");
    expect(cloudflareAddress('"Team, Inc" <a@b.co>')).toEqual({
      address: "a@b.co",
      name: "Team, Inc",
    });
  });
});
