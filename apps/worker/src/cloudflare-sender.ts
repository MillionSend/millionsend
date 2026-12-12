import {
  type CloudflareEmailClient,
  immediateSendEvents,
  isCloudflareApiError,
  type KeyedProviderEvent,
  normalizeMessageId,
  sendRawEmail,
} from "@millionsend/cloudflare";
import { parseMailbox } from "@millionsend/core";
import type { SesSender } from "./handlers/send-email.js";

/** How long one send may wait on Cloudflare: far inside the stalled-claim sweep's 15 minutes. */
const SEND_DEADLINE_MS = 60_000;

/**
 * Network failures that prove the request never reached Cloudflare: nothing
 * can have been sent, so the claim is released and the job retries. Any
 * other failure after the request went out may have been accepted.
 */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function causeCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let depth = 0; depth < 4 && e instanceof Error; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
    e = e.cause;
  }
  return undefined;
}

function envelopeAddress(value: string, what: string): string {
  const mailbox = parseMailbox(value);
  if (!mailbox) throw new Error(`${what} is not a single mailbox; refusing to send`);
  return mailbox.address;
}

/**
 * The Cloudflare Email Service transport behind the SesSender seam: the MIME
 * the worker built goes to REST send_raw, the envelope from the stored,
 * validated recipient fields (never the MIME headers), the sender from the
 * row's From. Cloudflare has no message tags, configuration sets or
 * tenants, so those parameters are SES's alone and ignored here.
 *
 * What the send itself answers — delivered at once, refused for good, held
 * by Cloudflare's suppression list — is handed to `onEvents` as provider
 * events carrying the email id, so status and suppressions update without
 * waiting on the event subscription (whose copies of the same outcomes
 * dedupe against these).
 */
export function createCloudflareSender(opts: {
  client: CloudflareEmailClient;
  onEvents?: ((events: KeyedProviderEvent[]) => Promise<void>) | undefined;
  deadlineMs?: number | undefined;
}): SesSender {
  const deadlineMs = opts.deadlineMs ?? SEND_DEADLINE_MS;
  return {
    async sendRaw({ raw, emailId, from, to, cc, bcc }) {
      if (!from) throw new Error("no envelope sender; refusing to send");
      const recipients = [...to, ...(cc ?? []), ...(bcc ?? [])].map((r) =>
        envelopeAddress(r, "recipient"),
      );
      if (recipients.length === 0) throw new Error("no envelope recipients; refusing to send");
      const deadline = AbortSignal.timeout(deadlineMs);
      const result = await sendRawEmail(opts.client, {
        from: envelopeAddress(from, "sender"),
        recipients,
        mime: raw,
        signal: deadline,
      }).catch((err: unknown) => {
        // Cloudflare's own answer (an API error with its code) means nothing
        // was taken, and so does a connection that never opened. A bare 5xx
        // is a gateway's page: the send behind it may have gone through.
        if (isCloudflareApiError(err) && (err.status < 500 || err.code !== null)) throw err;
        const code = causeCode(err);
        if (code && NOT_SENT_CODES.has(code)) throw err;
        // Past the deadline, or cut off once the request was out: Cloudflare
        // may hold the message, so the claim must stand.
        throw Object.assign(
          new Error(
            deadline.aborted
              ? "Cloudflare send passed its deadline"
              : "Cloudflare send failed after the request went out",
            { cause: err },
          ),
          { name: "AbortError" },
        );
      });
      const messageId = normalizeMessageId(result.messageId);
      const events = immediateSendEvents({ ...result, messageId }, { emailId });
      if (events.length > 0 && opts.onEvents) {
        // Best effort: the send stands, and the subscription reports the same outcomes.
        await opts.onEvents(events).catch((err: unknown) => {
          console.warn(`cloudflare: could not queue the send's own outcomes for ${emailId}`, err);
        });
      }
      return { messageId };
    },
  };
}
