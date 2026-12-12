import { accountPath, type CloudflareEmailClient } from "./client.js";

/** What Cloudflare answered for one accepted send, recipients by outcome. */
export interface CloudflareSendResult {
  messageId: string;
  /** Delivered while the request was open. */
  delivered: string[];
  /** Refused for good by the receiving server while the request was open. */
  permanentBounces: string[];
  /** Accepted, delivery still to come (its events report it). */
  queued: string[];
  /** Left out because they are on the account's suppression list (drop-suppressed domains only). */
  suppressed: string[];
}

interface SendResultWire {
  message_id?: unknown;
  delivered?: unknown;
  permanent_bounces?: unknown;
  queued?: unknown;
  suppressed_recipients?: unknown;
}

/** A recipient list entry: an address, or an object carrying one. */
function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    if (entry !== null && typeof entry === "object") {
      const { email, address, recipient } = entry as Record<string, unknown>;
      const found = [email, address, recipient].find((v) => typeof v === "string");
      return typeof found === "string" ? [found] : [];
    }
    return [];
  });
}

function sendResult(wire: SendResultWire | null | undefined): CloudflareSendResult {
  const messageId = wire?.message_id;
  if (typeof messageId !== "string" || messageId.length === 0) {
    throw new Error("Cloudflare accepted the send but returned no message_id");
  }
  return {
    messageId,
    delivered: addresses(wire?.delivered),
    permanentBounces: addresses(wire?.permanent_bounces),
    queued: addresses(wire?.queued),
    suppressed: addresses(wire?.suppressed_recipients),
  };
}

/**
 * One message as built: the MIME goes out byte for byte and the envelope
 * comes from the caller, never from the MIME headers, so a To header can
 * never widen delivery beyond what accept checked (Bcc rides the envelope
 * alone, as it does on SES).
 */
export async function sendRawEmail(
  client: CloudflareEmailClient,
  params: {
    /** The envelope sender: a bare address on a domain the account onboarded. */
    from: string;
    recipients: readonly string[];
    mime: Buffer | string;
    signal?: AbortSignal | undefined;
  },
): Promise<CloudflareSendResult> {
  if (params.recipients.length === 0) throw new Error("no envelope recipients; refusing to send");
  const { result } = await client.request<SendResultWire>(
    "POST",
    accountPath(client, "/email/sending/send_raw"),
    {
      body: {
        from: params.from,
        recipients: params.recipients,
        mime_message: typeof params.mime === "string" ? params.mime : params.mime.toString("utf8"),
      },
      signal: params.signal,
    },
  );
  return sendResult(result);
}

export interface CloudflareSimpleEmail {
  /** `Name <user@domain>` or a bare address. */
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** `Name <user@domain>` → Cloudflare's `{ address, name }`; a bare address stays a string. */
export function cloudflareAddress(value: string): string | { address: string; name: string } {
  const match = /^\s*"?([^"<>]*?)"?\s*<([^<>\s]+)>\s*$/.exec(value);
  if (!match) return value.trim();
  const [, name = "", address = ""] = match;
  return name ? { address, name } : address;
}

/**
 * One account message through the structured /send endpoint: Cloudflare
 * builds the MIME. The fallback for a sender no team owns (core
 * sendSystemMail routes the rest through the pipeline), like SES's Simple
 * send in @millionsend/ses.
 */
export async function sendSimpleEmail(
  client: CloudflareEmailClient,
  message: CloudflareSimpleEmail,
): Promise<CloudflareSendResult> {
  const { result } = await client.request<SendResultWire>(
    "POST",
    accountPath(client, "/email/sending/send"),
    {
      body: {
        from: cloudflareAddress(message.from),
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      },
    },
  );
  return sendResult(result);
}
