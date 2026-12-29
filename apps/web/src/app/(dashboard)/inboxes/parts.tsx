"use client";

import { holdRisk } from "@millionsend/core/release-rules";
import type { InboxSafety } from "@millionsend/db/schema";
import type { inferRouterOutputs } from "@trpc/server";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { confirmDialog } from "@/components/confirm-dialog";
import { EnvelopeGlyph } from "@/components/email-status-icon";
import {
  ArchiveIcon,
  DownloadIcon,
  InboxIcon,
  PaperclipIcon,
  SpamIcon,
  TrashIcon,
} from "@/components/icons/mail-icons";
import { MailFrame, MailText } from "@/components/mail-frame";
import { Select } from "@/components/select";
import type { BadgeTone } from "@/components/status-badge";
import { StatusTile, TONE_COLOR } from "@/components/status-tile";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { filesToAttachments, MAX_ATTACHMENT_BYTES, totalFileBytes } from "@/lib/attachments";
import { authenticatedSender } from "@/lib/auth-result";
import {
  addrSpec,
  capitalize,
  formatBytes,
  formatDayTime,
  formatRelative,
  mailDomain,
  senderName,
} from "@/lib/format";
import { trpcErrorCode } from "@/lib/trpc-error";
import type { AppRouter } from "@/server/routers";

type Outputs = inferRouterOutputs<AppRouter>["inboxes"];
/** The inbox as its page reads it: the wire Inbox plus the dashboard's own facts. */
export type InboxDetail = Outputs["get"];
export type ThreadRow = Outputs["threads"]["list"]["items"][number];
/** How a person's send from the inbox is named (core REPLY_FROM_NAMES). */
export type ReplyFromMode = InboxDetail["reply_from_name"];
export type ThreadMessage = Outputs["threads"]["emails"]["items"][number];
export type InboundScreening = Extract<ThreadMessage, { direction: "inbound" }>["screening"];
/** Held mail as the release dialog reads it, whichever screen opened it. */
export type QuarantinePreview = Outputs["quarantine"]["preview"];
/** A release's answer: delivered, or held again by the screening it ran first. */
export type ReleaseResult = Outputs["quarantine"]["release"];

export type SenderTrust =
  | "owner"
  | "allowlisted"
  | "known_thread"
  | "external"
  | "unauthenticated"
  | "failed";

const TRUST_TONE: Record<SenderTrust, BadgeTone> = {
  owner: "success",
  allowlisted: "success",
  known_thread: "success",
  external: "neutral",
  unauthenticated: "warn",
  failed: "danger",
};

/** Who a sender is to the inbox, in words; the tone follows how far it is trusted. */
export function TrustBadge({ trust }: { trust: SenderTrust }) {
  const t = useTranslations("inboxes");
  return <span className={`ms-badge ms-badge-${TRUST_TONE[trust]}`}>{t(`trust.${trust}`)}</span>;
}

/** The same as a list row's tile: tinted by the trust, its words in the tooltip. */
export function TrustTile({ trust }: { trust: SenderTrust }) {
  const t = useTranslations("inboxes");
  return (
    <StatusTile color={TONE_COLOR[TRUST_TONE[trust]]} label={t(`trust.${trust}`)}>
      <EnvelopeGlyph />
    </StatusTile>
  );
}

/** "Quarantined · prompt injection": why a message is held. */
export function QuarantinedBadge({ reason }: { reason: string | null }) {
  const t = useTranslations("inboxes");
  return (
    <span className="ms-badge ms-badge-danger">
      {t("badge.quarantined", { reason: reason && t.has(`qr.${reason}`) ? t(`qr.${reason}`) : "" })}
    </span>
  );
}

/** "Suspicious": delivered to the agent with a warning; the screening's scores are in its tooltip. */
export function SuspiciousBadge({
  injection,
  phishing,
}: {
  injection: number | null;
  phishing: number | null;
}) {
  const t = useTranslations("inboxes");
  const scores =
    injection === null && phishing === null
      ? []
      : [t("riskScores", { injection: injection ?? "–", phishing: phishing ?? "–" })];
  return (
    <Tooltip inline text={[t("suspiciousTip"), ...scores].join("\n")}>
      <span className="ms-badge ms-badge-warn">{t("received.verdict.suspicious")}</span>
    </Tooltip>
  );
}

/**
 * "Released by Ana Souza": held mail someone released (a person, a key or an
 * MCP client); why it was held, and when, in its tooltip.
 */
export function ReleasedBadge({
  screening,
  releasedAt,
}: {
  screening: InboundScreening;
  releasedAt: string;
}) {
  const t = useTranslations("inboxes");
  const locale = useLocale();
  const hold = holdOf(screening);
  const score = holdRisk(hold);
  const who = screening.released_by;
  // It ends a sentence, whose own period would double pt-BR's "há 2 min.".
  const time = formatRelative(releasedAt, locale).replace(/\.$/, "");
  const tip = [
    t("released.held", {
      code: hold.reason ?? "other",
      reason: hold.reason ? t(`qr.${hold.reason}`) : "",
      score: score === null ? "none" : String(score),
    }),
    who ? t("released.by", { who, time }) : t("released.at", { time }),
  ].join("\n");
  return (
    <Tooltip inline text={tip}>
      <span className="ms-badge ms-badge-warn">
        {who ? t("released.badge", { who }) : t("timeline.released")}
      </span>
    </Tooltip>
  );
}

/** What a hold rests on, as the thread wire, the Received page and the release dialog each carry it. */
interface Hold {
  reason: string | null;
  injectionScore: number | null;
  phishingScore: number | null;
  reasons: readonly string[];
}

/** A thread message's hold, as the other surfaces carry it. */
export function holdOf(screening: InboundScreening): Hold {
  return {
    reason: screening.quarantine_reason,
    injectionScore: screening.injection_score,
    phishingScore: screening.phishing_score,
    reasons: screening.reasons,
  };
}

/** The screening's reasons in words; a key with no words yet is left out. */
export function screeningReasonWords(
  t: ReturnType<typeof useTranslations>,
  reasons: readonly string[],
): string[] {
  return reasons.flatMap((key) =>
    t.has(`screeningReason.${key}`) ? [t(`screeningReason.${key}`)] : [],
  );
}

/**
 * Why mail is held, " · "-joined: its risk and the screening's reasons, led by
 * the reason itself where no badge beside the line names it. Empty when none
 * of that is known.
 */
export function heldWhy(
  t: ReturnType<typeof useTranslations>,
  hold: Hold,
  leadReason: boolean,
): string {
  const score = holdRisk(hold);
  const risk = score === null ? [] : [t("quarantine.risk", { score })];
  const words = screeningReasonWords(t, hold.reasons);
  const parts =
    leadReason && hold.reason
      ? [capitalize(t(`qr.${hold.reason}`)), ...risk, ...words]
      : [...risk.map(capitalize), ...words];
  return parts.join(" · ");
}

/**
 * A refused or failed release, or its preview, in words: the server's stable
 * message keys pick the copy, `fallback` words anything else.
 */
export function releaseErrorText(
  t: ReturnType<typeof useTranslations>,
  error: unknown,
  fallback: "quarantine.errors.failed" | "detail.error" = "quarantine.errors.failed",
): string {
  const key = (error as { message?: string } | null)?.message ?? "";
  if (t.has(`quarantine.errors.${key}`)) return t(`quarantine.errors.${key}`);
  return trpcErrorCode(error) === "NOT_FOUND" ? t("detail.notFound") : t(fallback);
}

/**
 * Why a send waits for a person, in words. A reason may carry its detail
 * after a colon (loop_guard:auto_submitted); an unknown one shows its key.
 * `sender` is the answered email's From, which reply_to_redirect names when known.
 */
export function approvalReasonList(
  t: ReturnType<typeof useTranslations>,
  reasons: string[],
  sender?: string | null,
): string[] {
  return reasons.map((reason) => {
    const key = reason.split(":")[0] ?? reason;
    // "none" can never be an address, so it selects the unnamed wording.
    if (t.has(`reason.${key}`)) return t(`reason.${key}`, { sender: sender || "none" });
    // Quarantine reasons, which activity rows name too.
    return t.has(`qr.${key}`) ? t(`qr.${key}`) : reason;
  });
}

export function approvalReasonWords(
  t: ReturnType<typeof useTranslations>,
  reasons: string[],
  sender?: string | null,
): string {
  return approvalReasonList(t, reasons, sender).join(" · ");
}

/** A thread message's own page: received mail under Inboxes, a send in the Emails log. */
export function messageHref(message: Pick<ThreadMessage, "id" | "direction">): string {
  return message.direction === "inbound"
    ? `/inboxes/received/${message.id}`
    : `/emails/${message.id}`;
}

/**
 * How often an open page of received mail reads it again: its download links
 * are signed for an hour, and a click on a lapsed one leaves the page.
 */
export const LINKS_REFETCH_MS = 30 * 60_000;

/**
 * What a message offers: held mail waits for its release (its Reply-To may be
 * forged, so it is answered only from its own page, by choice), malware is
 * never passed on, and a send that is canceled or still waits has reached no
 * one to write to again.
 */
export function offersOf(message: ThreadMessage): { reply: boolean; forward: boolean } {
  if (message.direction === "outbound") {
    return { reply: message.scheduled_at === null && message.status !== "canceled", forward: true };
  }
  const { verdict } = message.screening;
  const held = verdict === "pending" || verdict === "quarantined";
  return { reply: !held, forward: !held && message.virus_verdict !== "fail" };
}

/**
 * The message a thread's reply answers: the newest that offers one. A forward
 * went to someone outside the conversation, so it is answered only when picked.
 */
export function replyTarget(messages: readonly ThreadMessage[]): ThreadMessage | undefined {
  return messages.findLast(
    (message) =>
      offersOf(message).reply && (message.direction === "inbound" || message.forward_of === null),
  );
}

/** The bare addresses of a list of mailboxes, each once, without the ones in `taken`. */
function bareAddresses(mailboxes: readonly string[], taken: readonly string[] = []): string[] {
  const key = (mailbox: string) => addrSpec(mailbox).toLowerCase();
  const seen = new Set(taken.map(key));
  return mailboxes.flatMap((mailbox) => {
    const address = key(mailbox);
    if (seen.has(address)) return [];
    seen.add(address);
    return [addrSpec(mailbox)];
  });
}

/**
 * Whom a reply to `message` goes to, as core's replyRecipients picks them:
 * its Reply-To, else its sender; for a send of the inbox's, its recipients.
 */
export function replyGoesTo(
  message: Pick<ThreadMessage, "direction" | "from" | "to" | "reply_to">,
): string[] {
  if (message.direction === "outbound") return bareAddresses(message.to);
  return bareAddresses(message.reply_to.length > 0 ? message.reply_to : [message.from]);
}

/**
 * Whom "Reply all" adds to a plain reply, as core's replyRecipients copies
 * them: the answered message's other recipients (its cc alone for a send of
 * the inbox's), never the inbox itself or whom the reply already goes to.
 */
export function replyAllAdds(
  message: Pick<ThreadMessage, "direction" | "from" | "to" | "cc" | "reply_to">,
  inbox: Pick<InboxDetail, "email_address" | "receiving_address">,
): string[] {
  const copied = message.direction === "inbound" ? [...message.to, ...message.cc] : message.cc;
  const own = inbox.receiving_address
    ? [inbox.email_address, inbox.receiving_address]
    : [inbox.email_address];
  return bareAddresses(copied, [...own, ...replyGoesTo(message)]);
}

/** The inbox's kind as its tab names it. */
export function kindWord(t: ReturnType<typeof useTranslations>, kind: string): string {
  return t(kind === "human" ? "tabs.human" : "tabs.agent");
}

/**
 * The shared domain's name review answering a create or an edit, in words,
 * or null for any other error. Its 422 and 429 share their codes with other
 * refusals, and its two 503s share one, so the API's message tells them
 * apart. orRandom: whether an address left empty, random and so never
 * reviewed, gets past it.
 */
export function nameReviewError(
  t: ReturnType<typeof useTranslations>,
  error: unknown,
): { text: string; orRandom: boolean } | null {
  const code = trpcErrorCode(error);
  const message = (error as { message?: string } | null)?.message ?? "";
  if (code === "SERVICE_UNAVAILABLE") {
    // The team's subdomain itself waits for its name review: a random address waits too.
    return message.startsWith("Your team's subdomain")
      ? { text: t("create.errors.sharedPending"), orRandom: false }
      : { text: t("create.errors.reviewUnavailable"), orRandom: true };
  }
  // The name review's daily budgets, of refused names and of reviews.
  if (code === "TOO_MANY_REQUESTS" && message.startsWith("Too many names were")) {
    return { text: t("create.errors.tooManyNames"), orRandom: true };
  }
  if (code === "UNPROCESSABLE_CONTENT" && message.includes("can't be used on the shared domain")) {
    return { text: t("create.errors.nameRefused"), orRandom: true };
  }
  return null;
}

/** accept_from's choices, in the order every picker lists them. */
export const ACCEPT_FROM = [
  "anyone",
  "verified",
  "allowlist",
] as const satisfies readonly InboxSafety["accept_from"][];

/**
 * What an accept_from choice lets in; "anyone" on a people inbox works like a
 * plain mailbox, and the shared domain ignores owner addresses.
 */
export function acceptFromHint(
  t: ReturnType<typeof useTranslations>,
  kind: string,
  shared: boolean,
  value: InboxSafety["accept_from"],
): string {
  return t(`acceptFrom.${value === "anyone" && kind === "human" ? "anyoneHuman" : value}Hint`, {
    shared: shared ? "yes" : "no",
  });
}

/**
 * Whether an accept_from choice shows the warning card: an agent acts on what
 * it reads, where a person judges it.
 */
export function acceptFromWarns(kind: string, value: InboxSafety["accept_from"]): boolean {
  return kind === "agent" && value === "anyone";
}

const FROM_LINE = { margin: 0, fontSize: 12.5, color: "var(--ms-muted)" } as const;

/** The display name a send carries with `pick` (null: the inbox's setting), as FromLine shows it. */
export function pickedFromName(
  inbox: Pick<InboxDetail, "from_name" | "reply_from">,
  pick: ReplyFromMode | null,
): string | null {
  const choices = inbox.reply_from;
  if (!choices) return inbox.from_name;
  const mode = pick ?? choices.default;
  return (choices.options.find((o) => o.value === mode) ?? choices.options[0])?.name ?? null;
}

/**
 * The From line above a composer: the name this person's send carries, as
 * a picker when the inbox lets it carry another (reply_from). `pick` null
 * is the inbox's setting. `after` follows the line while the inbox has no
 * sender name.
 */
export function FromLine({
  inbox,
  pick,
  onPick,
  disabled = false,
  after,
}: {
  inbox: Pick<InboxDetail, "email_address" | "from_name" | "reply_from">;
  pick: ReplyFromMode | null;
  onPick: (mode: ReplyFromMode) => void;
  disabled?: boolean;
  after?: ReactNode;
}) {
  const t = useTranslations("inboxes");
  const choices = inbox.reply_from;
  const address = inbox.email_address;
  if (choices && choices.options.length > 1) {
    return (
      <div
        className="ms-mono"
        style={{ ...FROM_LINE, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}
      >
        <span>{t("compose.fromLabel")}</span>
        <Select
          value={pick ?? choices.default}
          onChange={(value) => {
            const option = choices.options.find((o) => o.value === value);
            if (option) onPick(option.value);
          }}
          ariaLabel={t("compose.fromLabel")}
          disabled={disabled}
          options={choices.options.map((o) => ({
            value: o.value,
            label: o.name ?? t("compose.addressOnly"),
          }))}
        />
        <span>
          {`<${address}>`}
          {inbox.from_name ? null : after}
        </span>
      </div>
    );
  }
  const name = pickedFromName(inbox, pick);
  return (
    <p className="ms-mono" style={FROM_LINE}>
      {name ? (
        t.rich("compose.fromNamed", {
          fromName: name,
          address,
          name: (chunks) => (
            <span style={{ color: "var(--ms-bone)", fontFamily: "var(--ms-font-sans)" }}>
              {chunks}
            </span>
          ),
        })
      ) : (
        <>
          {t("compose.from", { address })}
          {after}
        </>
      )}
    </p>
  );
}

/**
 * A thread message's body: its HTML in the sandboxed frame, else its text.
 * `foldQuote` tucks the quoted history away; `textOnly` leaves the HTML out.
 */
export function MessageBody({
  message,
  foldQuote,
  textOnly = false,
}: {
  message: ThreadMessage;
  foldQuote: boolean;
  textOnly?: boolean;
}) {
  const t = useTranslations("inboxes");
  if (message.html && !textOnly) {
    return (
      <MailFrame
        html={message.html}
        title={t("mail.title", { name: senderName(message.from) })}
        domain={mailDomain(addrSpec(message.from))}
        authenticated={
          message.direction === "inbound" && authenticatedSender(message.screening.sender_trust)
        }
        foldQuote={foldQuote}
      />
    );
  }
  return message.text ? <MailText text={message.text} foldQuote={foldQuote} /> : null;
}

/** A message's files as chips: one with a link downloads, one without is its name and size. */
export function AttachmentList({
  attachments,
}: {
  attachments: readonly {
    id: string;
    filename: string | null;
    size: number | null;
    download_url?: string | null;
  }[];
}) {
  const t = useTranslations("inboxes");
  if (attachments.length === 0) return null;
  return (
    <ul className="ms-files">
      {attachments.map(({ id, filename, size, download_url: url }) => {
        const name = filename ?? t("detail.unnamed");
        const file = (
          <>
            <PaperclipIcon size={12} strokeWidth={2} />
            <span className="ms-file-name">{name}</span>
            {size === null ? null : <span>{formatBytes(size)}</span>}
          </>
        );
        return (
          <li key={id}>
            {url ? (
              <a href={url} className="ms-chip" aria-label={t("message.downloadFile", { name })}>
                {file}
                <DownloadIcon size={12} strokeWidth={2} />
              </a>
            ) : (
              <span className="ms-chip">{file}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Where a thread can be moved. Sent is assigned, never chosen: nothing moves there, nor back there. */
export const MOVE_TO = ["inbox", "archive", "spam", "trash"] as const;
export type MoveFolder = (typeof MOVE_TO)[number];
export const FOLDER_ICONS: Record<MoveFolder, ReactNode> = {
  inbox: <InboxIcon />,
  archive: <ArchiveIcon />,
  spam: <SpamIcon />,
  trash: <TrashIcon />,
};

/** The signature the server closes the mail with, shown where it will go. */
export function SignatureNote({ signature }: { signature: string | null | undefined }) {
  const t = useTranslations("inboxes");
  if (!signature) return null;
  return (
    <div style={{ fontSize: "var(--ms-fs-label)", color: "var(--ms-muted)" }}>
      {t("compose.signature")}
      <div style={{ marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
        {signature}
      </div>
    </div>
  );
}

/**
 * Runs `send` from a button, or from ⌘↵ in one of the composer's inputs, with
 * every recipient in place: a recipient field adds what is still typed in it
 * as focus leaves it, so focus moves to `button` first and the `send` of the
 * render after that one runs. The button prevents its own mousedown: focus
 * moving then would add the recipient, resize the composer and let the click
 * land beside the button.
 */
export function useSending<A extends unknown[]>(send: (...args: A) => void) {
  const latest = useRef(send);
  latest.current = send;
  const button = useRef<HTMLButtonElement>(null);
  const sendFrom = (from: HTMLElement | null, ...args: A) => {
    flushSync(() => from?.focus());
    latest.current(...args);
  };
  const onKeyDown =
    (...args: A) =>
    (event: React.KeyboardEvent) => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      if (!(event.target instanceof HTMLInputElement)) return;
      // React bubbles a key pressed in the time picker up here through its portal.
      if (!event.currentTarget.contains(event.target)) return;
      event.preventDefault();
      sendFrom(button.current, ...args);
    };
  return { button, sendFrom, onKeyDown };
}

/** What the toast says once a send went through: held for approval, scheduled, or `sent`. */
export function useSentToast() {
  const t = useTranslations("inboxes");
  const locale = useLocale();
  return (kind: "sent" | "draft", scheduledAt: Date | undefined, sent: string) =>
    toast(
      kind === "draft"
        ? t("compose.drafted")
        : scheduledAt
          ? t("compose.scheduled", { time: formatDayTime(scheduledAt, locale) })
          : sent,
    );
}

const fileKey = (file: File) => `${file.name}:${file.size}:${file.lastModified}`;

/** A composer's attached files, read as base64 only when the send goes. */
export function useAttachedFiles() {
  const [files, setFiles] = useState<File[]>([]);
  const [reading, setReading] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const add = (picked: readonly File[]) => {
    const kept = new Set(files.map(fileKey));
    const next = [...files, ...picked.filter((file) => !kept.has(fileKey(file)))];
    const over = totalFileBytes(next) > MAX_ATTACHMENT_BYTES;
    setTooLarge(over);
    if (!over) setFiles(next);
  };
  const remove = (file: File) => {
    setTooLarge(false);
    setFiles(files.filter((f) => f !== file));
  };
  const clear = () => {
    setTooLarge(false);
    setFiles([]);
  };
  /** The files as the send's attachments; undefined when none are attached. */
  const read = async () => {
    if (files.length === 0) return undefined;
    setReading(true);
    try {
      return await filesToAttachments(files);
    } finally {
      setReading(false);
    }
  };
  return { files, reading, tooLarge, add, remove, clear, read };
}

/** The composer's attach button, a chip per file with its size and ✕, and the total-size refusal. */
export function AttachmentPicker({
  attached,
  disabled = false,
}: {
  attached: ReturnType<typeof useAttachedFiles>;
  disabled?: boolean;
}) {
  const t = useTranslations("inboxes");
  const input = useRef<HTMLInputElement>(null);
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
      <button
        type="button"
        className="ms-btn ms-btn-sm ms-btn-ghost"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <PaperclipIcon size={12} strokeWidth={2} />
        {t("compose.attach")}
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={(event) => {
          attached.add([...(event.target.files ?? [])]);
          // Lets the same file be picked again after its chip was removed.
          event.target.value = "";
        }}
      />
      {attached.files.map((file) => (
        <span key={fileKey(file)} className="ms-chip">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {file.name}
          </span>
          <span style={{ color: "var(--ms-faint)" }}>{formatBytes(file.size)}</span>
          <button
            type="button"
            aria-label={t("compose.removeFile", { name: file.name })}
            disabled={disabled}
            onClick={() => attached.remove(file)}
          >
            ✕
          </button>
        </span>
      ))}
      {attached.tooLarge ? (
        <div className="ms-field-error" style={{ margin: 0, flexBasis: "100%" }}>
          {t("compose.filesTooLarge", { max: formatBytes(MAX_ATTACHMENT_BYTES) })}
        </div>
      ) : null}
    </div>
  );
}

/** Asks before discarding held drafts, which nothing brings back. */
export function confirmDiscard(
  t: ReturnType<typeof useTranslations>,
  count: number,
): Promise<boolean> {
  return confirmDialog({
    title: t("draft.discardTitle", { count }),
    message: t("draft.discardBody", { count }),
    confirmLabel: t("draft.discard"),
    danger: true,
  });
}
