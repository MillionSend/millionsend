import { escapeHtml, visibleText } from "../html.js";
import { extractAddrSpec, normalizeAddress } from "../suppressions.js";
import type { InboxWarning } from "./types.js";

/** RFC 5322's line limit, which also bounds one msg-id. */
const MSG_ID_MAX = 998;
/** References an inbox send carries: the thread token, then the newest parents. */
export const REFERENCES_MAX = 20;

/** The `<…>` msg-ids in header values, in order, each once. */
export function msgIds(values: string | readonly string[] | null | undefined): string[] {
  const text = typeof values === "string" ? values : (values ?? []).join(" ");
  // Loose on purpose: callers validate what it finds, so a malformed id is
  // refused (the SMTP relay answers 554), never silently dropped.
  const ids = text.match(/<[^<>\s]+>/g) ?? [];
  return [...new Set(ids.filter((id) => id.length <= MSG_ID_MAX))];
}

/** Lowercase bare address of a mailbox, the form recipients are compared in. */
export function addressKey(mailbox: string): string {
  return normalizeAddress(extractAddrSpec(mailbox));
}

/** Header names compare without case; one value per name, the latest kept. */
export function setHeader(
  headers: Record<string, string>,
  name: string,
  value: string,
): Record<string, string> {
  const out = Object.fromEntries(
    Object.entries(headers).filter(([k]) => k.toLowerCase() !== name.toLowerCase()),
  );
  out[name] = value;
  return out;
}

export function headerValue(
  headers: Readonly<Record<string, string>> | null | undefined,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  return Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === lower)?.[1];
}

/**
 * In-Reply-To and References for a reply to `parent` (RFC 5322 §3.6.4):
 * its References and Message-ID, newest last, leaving room for the thread
 * token the accept puts first.
 */
export function replyHeaders(parent: {
  messageId: string | null;
  references: readonly string[];
}): Record<string, string> {
  const messageId = msgIds(parent.messageId)[0];
  const refs = msgIds([...parent.references, ...(messageId ? [messageId] : [])]).slice(
    -(REFERENCES_MAX - 1),
  );
  return {
    ...(messageId ? { "In-Reply-To": messageId } : {}),
    ...(refs.length > 0 ? { References: refs.join(" ") } : {}),
  };
}

/** References led by the thread token, so a reply from any client proves its thread. */
export function withThreadToken(
  headers: Readonly<Record<string, string>>,
  token: string,
): Record<string, string> {
  const rest = msgIds(headerValue(headers, "References"))
    .filter((id) => id !== token)
    .slice(-(REFERENCES_MAX - 1));
  return setHeader({ ...headers }, "References", [token, ...rest].join(" "));
}

export function replySubject(subject: string | null): string {
  const s = (subject ?? "").trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`.trim();
}

export function forwardSubject(subject: string | null): string {
  const s = (subject ?? "").trim();
  return /^fwd?:/i.test(s) ? s : `Fwd: ${s}`.trim();
}

/** "Wed, Aug 5, 2026 at 2:03 PM", the style forwarded headers use; in UTC. */
export function forwardDate(at: Date): string {
  const part = (opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(at);
  return `${part({ weekday: "short" })}, ${part({ month: "short", day: "numeric", year: "numeric" })} at ${part({ hour: "numeric", minute: "2-digit", hour12: true })}`;
}

export const FORWARD_MARKER = "---------- Forwarded message ---------";

/** Tags a forward_to copy of a message a people's inbox delivered with a warning. */
export const FORWARD_WARNING_TAG = "[Suspicious]";

/**
 * The note a warned message's forward_to copy opens with: the person reading
 * the copy never sees the dashboard's banner. Mirrors the dashboard's en
 * warning copy (apps/web/messages/en/inboxes.json, warning.*).
 */
export const FORWARD_WARNINGS: Record<InboxWarning, string> = {
  phishing: "Be careful: this looks like phishing. The sender may not be who they claim to be.",
  credential_lure:
    "Be careful: this asks for a password, code or card details on a page the sender doesn't own.",
  image_lure: "Be careful: an image in this message shows a login or payment form.",
  payment_request:
    "Be careful: this asks you to pay, change bank details or take another action from an unverified sender.",
  hidden_text: "Be careful: this message hides text from you, a common trick in phishing.",
  scam: "Be careful: this looks like a scam.",
  malware: "Be careful: this looks like it carries malware. Don't open its attachments or links.",
};

/** `value` as HTML that shows the same lines. */
const asHtml = (value: string) => escapeHtml(value).replaceAll("\n", "<br>");

interface MessageBody {
  html: string | null;
  text: string | null;
}

/** A person's message closed by the inbox's signature, set off as mail clients set theirs off. */
export function signedBody(body: MessageBody, signature: string | null): MessageBody {
  if (!signature) return body;
  const text = body.text ?? (body.html ? visibleText(body.html) : "");
  return {
    html:
      body.html === null
        ? null
        : `${body.html}<br><div>-- <br><div class="gmail_signature">${asHtml(signature)}</div></div>`,
    text: `${text ? `${text}\n\n` : ""}-- \n${signature}`,
  };
}

/** The most of an answered message a reply quotes. */
const QUOTE_MAX_CHARS = 20_000;

/**
 * A reply with the message it answers quoted under it, the way Gmail quotes
 * one, so every reader folds it. The quote is text on both sides: the
 * original's HTML could carry images that no longer resolve and trackers of
 * its sender's.
 */
export function quotedBody(
  body: MessageBody,
  original: { from: string; date: Date; text: string },
): MessageBody {
  const quoted =
    original.text.length > QUOTE_MAX_CHARS
      ? `${original.text.slice(0, QUOTE_MAX_CHARS)}…`
      : original.text;
  const attribution = `On ${forwardDate(original.date)}, ${original.from} wrote:`;
  const text = body.text ?? (body.html ? visibleText(body.html) : "");
  return {
    html:
      body.html === null
        ? null
        : `${body.html}<br><div class="gmail_quote"><div class="gmail_attr">${asHtml(attribution)}<br></div><blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${asHtml(quoted)}</blockquote></div>`,
    text: `${text}\n\n${attribution}\n${quoted.replace(/^/gm, "> ")}`,
  };
}

/** One message as a forward quotes it. */
export interface ForwardedOriginal {
  from: string;
  date: Date;
  subject: string | null;
  to: readonly string[];
  html: string | null;
  text: string | null;
}

/**
 * A forward's body: the note, then the original under Gmail's marker and
 * its From, Date, Subject and To lines. The HTML part exists when either
 * side has HTML; text bodies are escaped into it.
 */
export function forwardedMessage(
  note: { html: string | null; text: string | null },
  original: ForwardedOriginal,
): { html: string | null; text: string } {
  const lines = [
    FORWARD_MARKER,
    `From: ${original.from}`,
    `Date: ${forwardDate(original.date)}`,
    `Subject: ${original.subject ?? ""}`,
    `To: ${original.to.join(", ")}`,
  ];
  const noteText = note.text ?? (note.html ? visibleText(note.html) : "");
  const originalText = original.text ?? (original.html ? visibleText(original.html) : "");
  const text = `${noteText ? `${noteText}\n\n` : ""}${lines.join("\n")}\n\n${originalText}`;
  if (note.html === null && original.html === null) return { html: null, text };
  const noteHtml = note.html ?? (note.text ? asHtml(note.text) : "");
  const html = `${noteHtml ? `${noteHtml}<br><br>` : ""}<div class="gmail_quote">${lines.map(asHtml).join("<br>")}<br><br>${original.html ?? asHtml(originalText)}</div>`;
  return { html, text };
}

/**
 * Who a reply goes to, Resend's rule: the answered message's Reply-To, else
 * its sender, or for mail the inbox sent, its recipients. reply_all copies
 * the other recipients into cc (the inbox's own addresses aside); bcc never.
 * The first field to name an address keeps it.
 */
export function replyRecipients(p: {
  target:
    | {
        direction: "inbound";
        from: string;
        replyTo: readonly string[];
        to: readonly string[];
        cc: readonly string[];
      }
    | { direction: "outbound"; to: readonly string[]; cc: readonly string[] };
  replyAll: boolean;
  own: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
}): { to: string[]; cc: string[]; bcc: string[] } {
  const { target } = p;
  const to =
    target.direction === "inbound"
      ? target.replyTo.length > 0
        ? target.replyTo
        : [target.from]
      : target.to;
  const own = new Set(p.own.map(addressKey));
  const copied = !p.replyAll
    ? []
    : target.direction === "inbound"
      ? [...target.to, ...target.cc]
      : target.cc;
  const seen = new Set<string>();
  const keep = (list: readonly string[]) =>
    list.filter((m) => {
      const key = addressKey(m);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    to: keep(to),
    cc: keep([...copied.filter((m) => !own.has(addressKey(m))), ...p.cc]),
    bcc: keep(p.bcc),
  };
}
