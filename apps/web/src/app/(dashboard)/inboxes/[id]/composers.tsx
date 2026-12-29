"use client";

import { useMutation } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { DraftBanner } from "@/components/draft-banner";
import { ForwardIcon, XIcon } from "@/components/icons/mail-icons";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { ConfirmKeycap } from "@/components/modal-footer";
import { Select } from "@/components/select";
import { BtnSpinner } from "@/components/spinner";
import { Tooltip } from "@/components/tooltip";
import { badAddresses } from "@/lib/email-input";
import { forwardSubject } from "@/lib/email-preview";
import { formatRelative, senderName } from "@/lib/format";
import { htmlToText } from "@/lib/html";
import { useTRPC } from "@/lib/trpc";
import { useLocalDraft } from "@/lib/use-local-draft";
import { AddressField, CopyFields, CopyLink } from "../address-field";
import {
  AttachedFiles,
  AttachmentList,
  FromLine,
  type InboxDetail,
  MessageBody,
  type ReplyFromMode,
  replyAllAdds,
  replyGoesTo,
  SignatureNote,
  type ThreadMessage,
  useAttachedFiles,
  useSending,
  useSentToast,
} from "../parts";
import { SendLater } from "../send-later";

export type ForwardMode = "inline" | "attachment";

const CAPTION: React.CSSProperties = { fontSize: "var(--ms-fs-label)", color: "var(--ms-muted)" };
/** One column that never outgrows its box: long names and addresses wrap or are cut inside it. */
const COLUMN: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr)",
  minWidth: 0,
};

/** The text being written. */
function useWriting() {
  const [html, setHtml] = useState("");
  // The editor reads its value on mount only: a new seed remounts it, focused.
  const [seed, setSeed] = useState(0);
  const reseed = (next: string) => {
    setHtml(next);
    setSeed((n) => n + 1);
  };
  return { html, text: htmlToText(html), setHtml, seed, reseed };
}

function WritingField<T>({
  writing,
  draft,
  onRestore,
  placeholder,
  ariaLabel,
  onSubmit,
  attached,
  disabled,
  autoFocus = false,
}: {
  writing: ReturnType<typeof useWriting>;
  /** What is written, mirrored in this browser until it goes out. */
  draft: ReturnType<typeof useLocalDraft<T>>;
  /** Puts a draft an earlier visit left back in place. */
  onRestore: (saved: T) => void;
  placeholder: string;
  ariaLabel: string;
  onSubmit: () => void;
  /** The files that go with it; absent where none can be added. */
  attached?: ReturnType<typeof useAttachedFiles>;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const { html, seed, reseed } = writing;
  return (
    <div>
      <MessageEditor
        key={seed}
        value={{ document: null, html }}
        compact={{
          placeholder,
          ariaLabel,
          onSubmit,
          autoFocus: autoFocus || seed > 0,
          disabled,
          ...(attached
            ? {
                onAttach: attached.add,
                footer: <AttachedFiles attached={attached} disabled={disabled} />,
              }
            : {}),
        }}
        onChange={(change) => writing.setHtml(change.html ?? "")}
      />
      {draft.recovered ? (
        // Either answer takes the banner away, so focus goes on to the editor.
        <DraftBanner
          savedAt={draft.recovered.savedAt}
          onRestore={() => {
            if (!draft.recovered) return;
            onRestore(draft.recovered.data);
            draft.acceptRecovered();
          }}
          onDiscard={() => {
            draft.discardRecovered();
            reseed(html);
          }}
        />
      ) : null}
    </div>
  );
}

/** Brings a composer into view whole, then focuses the field to write in. */
function reveal(box: HTMLElement | null, field: string) {
  box?.scrollIntoView({ block: "nearest" });
  box?.querySelector<HTMLElement>(field)?.focus({ preventScroll: true });
}

/** What `reveal` keeps under a composer: what its thread's own end keeps (components.css). */
const CLEAR_OF_EDGE: React.CSSProperties = { scrollMarginBottom: "var(--ms-thread-end)" };

/** Marks a composer that holds something Esc must not close over (ThreadPane reads it). */
const written = (is: boolean) => ({ "data-draft-editing": is ? "" : undefined });

/** What a reply's local draft keeps: whom it was written to goes with it. */
interface ReplyDraft {
  html: string;
  emailId: string;
  cc: string[];
  bcc: string[];
}
const NO_REPLY: ReplyDraft = { html: "", emailId: "", cc: [], bcc: [] };

/**
 * Answers `target`. One instance per thread, since the pane is keyed by
 * thread: another message picked to answer changes whom it goes to and keeps
 * what was written. A `focusAt` that goes up brings the composer into view,
 * ready to write in.
 */
export function ReplyComposer({
  inbox,
  threadId,
  target,
  focusAt,
  onAnswer,
  onSent,
  onForward,
}: {
  inbox: InboxDetail;
  threadId: string;
  target: ThreadMessage;
  focusAt: number;
  /** Makes that message the one to answer, whatever arrives after it. */
  onAnswer: (emailId: string) => void;
  /** A reply to that message went out; another may be the target by then. */
  onSent: (emailId: string) => void;
  /** Forwards `target` instead; absent when it can't be. */
  onForward?: (() => void) | undefined;
}) {
  const t = useTranslations("inboxes");
  const trpc = useTRPC();
  const sentToast = useSentToast();
  const box = useRef<HTMLDivElement>(null);
  const writing = useWriting();
  const { html, text } = writing;
  const [copies, setCopies] = useState(false);
  const [cc, setCc] = useState<string[]>([]);
  const [bcc, setBcc] = useState<string[]>([]);
  // A string is the text alone, as drafts were stored before they kept the rest.
  const draft = useLocalDraft<ReplyDraft | string>({
    storageKey: `ms-draft:inbox-reply:${threadId}`,
    state: useMemo(
      () =>
        html === "" && cc.length + bcc.length === 0
          ? NO_REPLY
          : { html, emailId: target.id, cc, bcc },
      [html, target.id, cc, bcc],
    ),
    initialState: NO_REPLY,
  });
  const restore = (saved: ReplyDraft | string) => {
    const reply = typeof saved === "string" ? { ...NO_REPLY, html: saved } : saved;
    onAnswer(reply.emailId);
    setCc(reply.cc);
    setBcc(reply.bcc);
    setCopies(reply.cc.length + reply.bcc.length > 0);
    writing.reseed(reply.html);
  };
  const [quote, setQuote] = useState(true);
  const [pick, setPick] = useState<ReplyFromMode | null>(null);
  const attached = useAttachedFiles();
  const [unreadable, setUnreadable] = useState(false);
  const reply = useMutation(
    trpc.inboxes.reply.mutationOptions({
      onSuccess: (result, { scheduledAt, emailId }) => {
        sentToast(result.kind, scheduledAt, t("compose.sent"));
        draft.markSaved(NO_REPLY);
        setCopies(false);
        setCc([]);
        setBcc([]);
        setQuote(true);
        setPick(null);
        attached.clear();
        writing.reseed("");
        onSent(emailId);
      },
    }),
  );
  useEffect(() => {
    if (focusAt > 0) reveal(box.current, '[contenteditable="true"]');
  }, [focusAt]);
  const holds = html !== "" || cc.length + bcc.length + attached.files.length > 0;
  const keepTarget = useEffectEvent(() => onAnswer(target.id));
  // New mail in the thread becomes the message to answer only while nothing is written.
  useEffect(() => {
    if (holds) keepTarget();
  }, [holds]);
  const pending = reply.isPending || attached.reading;
  const ready = text !== "" && !pending && badAddresses([...cc, ...bcc]).length === 0;
  const others = replyAllAdds(target, inbox);
  const { quotable } = target;
  const send = (replyAll: boolean, scheduledAt?: Date) => {
    if (!ready) return;
    setUnreadable(false);
    attached.read().then(
      (attachments) =>
        reply.mutate({
          inboxId: inbox.id,
          threadId,
          emailId: target.id,
          html,
          text,
          replyAll,
          cc,
          bcc,
          quote: quotable && quote,
          ...(attachments ? { attachments } : {}),
          ...(pick ? { fromName: pick } : {}),
          ...(scheduledAt ? { scheduledAt } : {}),
        }),
      () => setUnreadable(true),
    );
  };
  const { button, sendFrom, onKeyDown } = useSending(send);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: ⌘↵ for the inputs inside, not a control
    <div
      ref={box}
      style={{ ...COLUMN, ...CLEAR_OF_EDGE, gap: 8 }}
      onKeyDown={onKeyDown(false)}
      {...written(holds)}
    >
      <FromLine inbox={inbox} pick={pick} onPick={setPick} disabled={pending} />
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: 12,
        }}
      >
        <span
          className="ms-mono"
          style={{ fontSize: 12.5, color: "var(--ms-muted)", overflowWrap: "anywhere" }}
        >
          {t("draft.to", { addresses: replyGoesTo(target).join(", ") })}
        </span>
        {copies ? null : (
          <span style={{ flex: "none" }}>
            <CopyLink onClick={() => setCopies(true)} disabled={pending} />
          </span>
        )}
      </div>
      {copies ? (
        <CopyFields
          idPrefix="reply"
          inboxId={inbox.id}
          cc={cc}
          bcc={bcc}
          onCc={setCc}
          onBcc={setBcc}
          disabled={pending}
        />
      ) : null}
      <WritingField
        writing={writing}
        draft={draft}
        onRestore={restore}
        placeholder={t("compose.replyPlaceholder")}
        ariaLabel={t("compose.message")}
        onSubmit={() => send(false)}
        attached={attached}
        disabled={pending}
        autoFocus={focusAt > 0}
      />
      <SignatureNote signature={inbox.signature} />
      {quotable ? (
        <label
          style={{
            ...CAPTION,
            display: "flex",
            alignItems: "center",
            gap: 8,
            justifySelf: "start",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            className="ms-checkbox"
            checked={quote}
            disabled={pending}
            onChange={(event) => setQuote(event.target.checked)}
          />
          {t("compose.quote")}
        </label>
      ) : null}
      {reply.error || unreadable ? (
        <div role="alert" className="ms-field-error" style={{ margin: 0 }}>
          {unreadable ? t("compose.fileUnreadable") : reply.error?.message}
        </div>
      ) : null}
      <span style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
        {onForward ? (
          <button
            type="button"
            className="ms-btn ms-btn-secondary"
            style={{ marginRight: "auto" }}
            disabled={pending}
            onClick={onForward}
          >
            <ForwardIcon /> {t("detail.forward")}
          </button>
        ) : null}
        {others.length > 0 ? (
          <Tooltip
            inline
            focusableChild
            text={t("compose.replyAllHint", { addresses: others.join(", ") })}
          >
            <button
              type="button"
              className="ms-btn ms-btn-secondary"
              disabled={!ready}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => sendFrom(event.currentTarget, true)}
            >
              {t("compose.replyAll")}
            </button>
          </Tooltip>
        ) : null}
        {/* One item, so the clock never wraps away from its button. */}
        <span style={{ display: "flex", gap: 8 }}>
          {inbox.shared ? null : <SendLater disabled={!ready} onPick={(at) => send(false, at)} />}
          <button
            ref={button}
            type="button"
            className="ms-btn ms-btn-primary"
            disabled={!ready}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => sendFrom(event.currentTarget, false)}
          >
            <BtnSpinner on={pending} />
            {t("detail.reply")} <ConfirmKeycap />
          </button>
        </span>
      </span>
    </div>
  );
}

/**
 * Passes one message of the thread on: a note above the original and its
 * files, or the original attached whole as a .eml. The server builds both.
 * `focusAt` as in ReplyComposer.
 */
export function ForwardComposer({
  inbox,
  threadId,
  message,
  mode,
  onMode,
  focusAt,
  closeLabel,
  onClose,
  onSent,
}: {
  inbox: InboxDetail;
  threadId: string;
  message: ThreadMessage;
  mode: ForwardMode;
  onMode: (mode: ForwardMode) => void;
  focusAt: number;
  closeLabel: string;
  /** Also called as the forward goes out, unless another message's took its place. */
  onClose: () => void;
  onSent: () => void;
}) {
  const t = useTranslations("inboxes");
  const locale = useLocale();
  const trpc = useTRPC();
  const sentToast = useSentToast();
  const box = useRef<HTMLElement>(null);
  const writing = useWriting();
  const draft = useLocalDraft({
    storageKey: `ms-draft:inbox-forward:${message.id}`,
    state: writing.html,
    initialState: "",
  });
  const initialSubject = forwardSubject(message.subject);
  const [subject, setSubject] = useState(initialSubject);
  const [to, setTo] = useState<string[]>([]);
  const [copies, setCopies] = useState(false);
  const [cc, setCc] = useState<string[]>([]);
  const [bcc, setBcc] = useState<string[]>([]);
  const [pick, setPick] = useState<ReplyFromMode | null>(null);
  const [shown, setShown] = useState(false);
  const forward = useMutation(
    trpc.inboxes.forward.mutationOptions({
      onSuccess: (result, { scheduledAt }) => {
        sentToast(result.kind, scheduledAt, t("compose.forwarded"));
        // The note on screen is what went out, so unmounting stores nothing.
        draft.markSaved();
        onSent();
      },
    }),
  );
  useEffect(() => {
    if (focusAt > 0) reveal(box.current, "#forward-to");
  }, [focusAt]);
  const pending = forward.isPending;
  // To may be empty: its address can still be typed, and joins it as the button is pressed.
  const ready =
    !pending && subject.trim() !== "" && badAddresses([...to, ...cc, ...bcc]).length === 0;
  const send = (scheduledAt?: Date) => {
    if (!ready) return;
    if (to.length === 0) {
      box.current?.querySelector<HTMLElement>("#forward-to")?.focus();
      return;
    }
    forward.mutate(
      {
        inboxId: inbox.id,
        threadId,
        emailId: message.id,
        to,
        cc,
        bcc,
        subject: subject.trim(),
        html: writing.html,
        text: writing.text,
        mode,
        ...(pick ? { fromName: pick } : {}),
        ...(scheduledAt ? { scheduledAt } : {}),
      },
      // Given here, it is not called once this composer is gone.
      { onSuccess: onClose },
    );
  };
  const { button, sendFrom, onKeyDown } = useSending(send);
  const original = [
    [t("compose.fromLabel"), message.from],
    [
      t("compose.date"),
      new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(message.received_at),
      ),
    ],
    [t("compose.subject"), message.subject ?? t("noSubject")],
    [t("compose.to"), message.to.join(", ")],
  ] as const;
  return (
    <section
      ref={box}
      aria-label={t("detail.forward")}
      style={{
        ...COLUMN,
        ...CLEAR_OF_EDGE,
        gap: 14,
        padding: 16,
        border: "1px solid var(--ms-line-strong)",
        borderRadius: 12,
        background: "var(--ms-panel)",
      }}
      onKeyDown={onKeyDown()}
      {...written(
        writing.html !== "" || to.length + cc.length + bcc.length > 0 || subject !== initialSubject,
      )}
    >
      <header style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ display: "flex", color: "var(--ms-muted)" }}>
          <ForwardIcon size={15} />
        </span>
        <span style={{ fontWeight: 600, color: "var(--ms-bone)" }}>{t("detail.forward")}</span>
        <span style={{ ...CAPTION, minWidth: 0, overflowWrap: "anywhere" }}>
          {t("compose.forwardOf", {
            name: senderName(message.from),
            time: formatRelative(message.received_at, locale),
          })}
        </span>
        <span style={{ marginLeft: "auto" }}>
          <Tooltip inline focusableChild text={closeLabel}>
            <button
              type="button"
              className="ms-menu-trigger-bare"
              style={{ color: "var(--ms-muted)", margin: "-6px -8px -6px 0" }}
              aria-label={closeLabel}
              disabled={pending}
              onClick={onClose}
            >
              <XIcon />
            </button>
          </Tooltip>
        </span>
      </header>
      <FromLine inbox={inbox} pick={pick} onPick={setPick} disabled={pending} />
      <AddressField
        id="forward-to"
        name="to"
        inboxId={inbox.id}
        value={to}
        onChange={setTo}
        disabled={pending}
        action={copies ? null : <CopyLink onClick={() => setCopies(true)} disabled={pending} />}
      />
      {copies ? (
        <CopyFields
          idPrefix="forward"
          inboxId={inbox.id}
          cc={cc}
          bcc={bcc}
          onCc={setCc}
          onBcc={setBcc}
          disabled={pending}
        />
      ) : null}
      <div className="ms-field">
        <label htmlFor="forward-subject">{t("compose.subject")}</label>
        <input
          id="forward-subject"
          className="ms-input"
          style={{ width: "100%" }}
          value={subject}
          maxLength={2000}
          disabled={pending}
          onChange={(event) => setSubject(event.target.value)}
        />
      </div>
      <div style={{ ...COLUMN, gap: 6 }}>
        <span style={CAPTION}>{t("compose.note")}</span>
        <WritingField
          writing={writing}
          draft={draft}
          onRestore={writing.reseed}
          placeholder={t("compose.notePlaceholder")}
          ariaLabel={t("compose.note")}
          onSubmit={() => send()}
          disabled={pending}
        />
      </div>
      <SignatureNote signature={inbox.signature} />
      <div style={{ ...COLUMN, gap: 6 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "6px 12px",
          }}
        >
          <span style={CAPTION}>{t("compose.original")}</span>
          {/* Mail the inbox sent has no source to attach, only the text of it to quote. */}
          {message.direction === "inbound" ? (
            <Select
              value={mode}
              onChange={(value) => onMode(value === "attachment" ? "attachment" : "inline")}
              ariaLabel={t("compose.mode")}
              disabled={pending}
              options={[
                { value: "inline", label: t("compose.inline") },
                { value: "attachment", label: t("compose.attachment") },
              ]}
            />
          ) : null}
        </div>
        <div
          style={{
            ...COLUMN,
            gap: 10,
            padding: "10px 12px",
            border: "1px solid var(--ms-line)",
            borderRadius: "var(--ms-r-input)",
          }}
        >
          <dl
            style={{
              margin: 0,
              display: "grid",
              gridTemplateColumns: "auto minmax(0, 1fr)",
              gap: "3px 12px",
              fontSize: "var(--ms-fs-label)",
            }}
          >
            {original.map(([label, value]) => (
              <div key={label} style={{ display: "contents" }}>
                <dt style={{ color: "var(--ms-muted)" }}>{label}</dt>
                <dd style={{ margin: 0, color: "var(--ms-bone)", overflowWrap: "anywhere" }}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {shown ? <MessageBody message={message} foldQuote={false} /> : null}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <AttachmentList
              attachments={message.attachments.map((file) => ({ ...file, download_url: null }))}
            />
            {message.html || message.text ? (
              <button
                type="button"
                className="ms-link"
                style={{
                  font: "inherit",
                  fontSize: "var(--ms-fs-label)",
                  background: "none",
                  border: 0,
                  padding: 0,
                  cursor: "pointer",
                  marginLeft: "auto",
                }}
                aria-expanded={shown}
                onClick={() => setShown(!shown)}
              >
                {t(shown ? "compose.hideOriginal" : "compose.showOriginal")}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {forward.error ? (
        <div role="alert" className="ms-field-error" style={{ margin: 0 }}>
          {forward.error.message}
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          disabled={pending}
          onClick={onClose}
        >
          {closeLabel}
        </button>
        <span style={{ display: "flex", gap: 8 }}>
          {inbox.shared ? null : <SendLater disabled={!ready || to.length === 0} onPick={send} />}
          <button
            ref={button}
            type="button"
            className="ms-btn ms-btn-primary"
            disabled={!ready}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => sendFrom(event.currentTarget)}
          >
            <BtnSpinner on={pending} />
            {t("detail.forward")} <ConfirmKeycap />
          </button>
        </span>
      </div>
    </section>
  );
}
