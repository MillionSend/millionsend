"use client";

import { FROM_NAME_MAX } from "@millionsend/core/inbox-username";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { DraftBanner } from "@/components/draft-banner";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { Modal } from "@/components/modal";
import { ConfirmKeycap, ModalFooter } from "@/components/modal-footer";
import { BtnSpinner } from "@/components/spinner";
import { StatusDot } from "@/components/status-badge";
import { TONE_COLOR } from "@/components/status-tile";
import { toast } from "@/components/toast";
import { badAddresses } from "@/lib/email-input";
import { formatDayTime } from "@/lib/format";
import { htmlToText } from "@/lib/html";
import { firstRecipientDomain, type SendCheck, sendChecks } from "@/lib/send-checks";
import { useTRPC } from "@/lib/trpc";
import { useLocalDraft } from "@/lib/use-local-draft";
import { AddressField, CopyFields, CopyLink } from "../address-field";
import {
  AttachmentPicker,
  FromLine,
  type InboxDetail,
  nameReviewError,
  pickedFromName,
  type ReplyFromMode,
  SignatureNote,
  useAttachedFiles,
} from "../parts";
import { SendLater } from "../send-later";

/** What a new email holds before it is sent, and what its local draft keeps. */
interface NewMail {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
}
const EMPTY_MAIL: NewMail = { to: [], cc: [], bcc: [], subject: "", html: "" };

/** A new conversation from the inbox; the inbox's send rules may hold it as a draft. */
export function SendDialog({
  open,
  onClose,
  inbox,
}: {
  open: boolean;
  onClose: () => void;
  inbox: Pick<
    InboxDetail,
    "id" | "name" | "from_name" | "email_address" | "reply_from" | "shared" | "signature"
  >;
}) {
  const t = useTranslations("inboxes");
  const common = useTranslations("common");
  const locale = useLocale();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const inboxId = inbox.id;
  const [mail, setMail] = useState(EMPTY_MAIL);
  const edit = (patch: Partial<NewMail>) => setMail((current) => ({ ...current, ...patch }));
  const { to, cc, bcc, subject, html } = mail;
  const [copies, setCopies] = useState(false);
  // The editor seeds from html on mount: the Modal unmounts it on close, so a
  // reopen shows what was typed and a send leaves it empty. A new seed remounts
  // it in place, focused.
  const [seed, setSeed] = useState(0);
  const draft = useLocalDraft({
    storageKey: `ms-draft:inbox-send:${inboxId}`,
    state: mail,
    initialState: EMPTY_MAIL,
  });
  const [pick, setPick] = useState<ReplyFromMode | null>(null);
  const attached = useAttachedFiles();
  const [unreadable, setUnreadable] = useState(false);
  const send = useMutation(
    trpc.inboxes.send.mutationOptions({
      onSuccess: (result, { scheduledAt }) => {
        toast(
          result.kind === "draft"
            ? t("compose.drafted")
            : scheduledAt
              ? t("compose.scheduled", { time: formatDayTime(scheduledAt, locale) })
              : t("compose.sent"),
        );
        void queryClient.invalidateQueries({ queryKey: trpc.inboxes.pathKey() });
        // An older draft still on offer is another email: this one was never stored over it.
        if (!draft.recovered) draft.markSaved(EMPTY_MAIL);
        setMail(EMPTY_MAIL);
        setCopies(false);
        setSeed(0);
        setPick(null);
        attached.clear();
        onClose();
      },
    }),
  );
  const [naming, setNaming] = useState(false);
  const [fromName, setFromName] = useState("");
  const rename = useMutation(
    trpc.inboxes.update.mutationOptions({
      onSuccess: () => {
        setNaming(false);
        void queryClient.invalidateQueries({
          queryKey: trpc.inboxes.get.queryKey({ id: inboxId }),
        });
      },
    }),
  );
  const saveName = () => {
    if (fromName.trim() === "" || rename.isPending) return;
    rename.mutate({ id: inboxId, fromName: fromName.trim() });
  };
  const { reset } = send;
  const { reset: resetRename } = rename;
  const text = htmlToText(html);
  const pending = send.isPending || attached.reading;
  // To may be empty: its address can still be typed, and joins it as Send is pressed.
  const sendable =
    !pending &&
    badAddresses([...to, ...cc, ...bcc]).length === 0 &&
    subject.trim() !== "" &&
    text !== "";
  const submit = (scheduledAt?: Date) => {
    if (!sendable) return;
    if (to.length === 0) {
      document.getElementById("send-to")?.focus();
      return;
    }
    setUnreadable(false);
    attached.read().then(
      (attachments) =>
        send.mutate({
          inboxId,
          to,
          cc,
          bcc,
          subject: subject.trim(),
          html,
          text,
          ...(attachments ? { attachments } : {}),
          ...(pick ? { fromName: pick } : {}),
          ...(scheduledAt ? { scheduledAt } : {}),
        }),
      () => setUnreadable(true),
    );
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const sendRef = useRef<HTMLButtonElement>(null);
  const confirm = useCallback(() => {
    // A recipient field adds what is still typed in it as focus leaves it.
    flushSync(() => sendRef.current?.focus());
    submitRef.current();
  }, []);
  const close = useCallback(() => {
    reset();
    resetRename();
    setNaming(false);
    setSeed(0);
    setPick(null);
    onClose();
  }, [reset, resetRename, onClose]);

  const context = useQuery(
    trpc.inboxes.sendContext.queryOptions({ id: inboxId }, { enabled: open }),
  );
  const recipientDomain = firstRecipientDomain(to.join(" "));
  const history = useQuery(
    trpc.inboxes.contactHistory.queryOptions(
      { id: inboxId, domain: recipientDomain ?? "" },
      { enabled: open && recipientDomain !== null },
    ),
  );
  const checks = sendChecks({
    subject,
    // The signature signs the message off, as it does in the mail that goes out.
    text: text && inbox.signature ? `${text}\n${inbox.signature}` : text,
    fromName: pickedFromName(inbox, pick),
    address: inbox.email_address,
    domain: context.data?.domain ? { ...context.data.domain, shared: context.data.shared } : null,
    recipientDomain,
    contactBefore: history.data?.seen ?? null,
  });
  const worth = checks.filter((check) => check.tone === "warn").length;
  const label = (check: SendCheck) => t(`compose.checks.${check.key}.label`, check.params);
  const domainRow = checks.find((check) => check.key.startsWith("domain"));
  const rows =
    worth === 0
      ? [
          {
            key: "allGood",
            tone: "success" as const,
            text: t("compose.checks.allGood", { auth: domainRow ? label(domainRow) : "" }),
            hint: null,
          },
        ]
      : checks.map((check) => ({
          key: check.key,
          tone: check.tone,
          text: label(check),
          hint: t.has(`compose.checks.${check.key}.hint`)
            ? t(`compose.checks.${check.key}.hint`, check.params)
            : null,
        }));

  return (
    <Modal open={open} onClose={close} onConfirm={confirm} title={t("sendEmail")}>
      <form
        style={{ display: "grid", gap: 14, marginTop: 12 }}
        onSubmit={(event) => {
          event.preventDefault();
          confirm();
        }}
      >
        <div style={{ display: "grid", gap: 8 }}>
          <FromLine
            inbox={inbox}
            pick={pick}
            onPick={setPick}
            disabled={send.isPending}
            after={
              naming ? null : (
                <>
                  {" "}
                  <button
                    type="button"
                    className="ms-link"
                    style={{
                      font: "inherit",
                      fontFamily: "var(--ms-font-sans)",
                      background: "none",
                      border: 0,
                      padding: 0,
                      cursor: "pointer",
                    }}
                    onClick={() => {
                      setFromName(inbox.name === inbox.email_address ? "" : inbox.name);
                      setNaming(true);
                    }}
                  >
                    {t("compose.setSenderName")}
                  </button>
                </>
              )
            }
          />
          {naming ? (
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input
                className="ms-input"
                style={{ flex: 1, minWidth: 0 }}
                // biome-ignore lint/a11y/noAutofocus: the field appears on the click that asked for it
                autoFocus
                aria-label={t("edit.fromName")}
                value={fromName}
                maxLength={FROM_NAME_MAX}
                disabled={rename.isPending}
                onChange={(event) => setFromName(event.target.value)}
                // Enter here saves the name; the form around it would send the mail.
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    saveName();
                  }
                }}
              />
              <button
                type="button"
                className="ms-btn ms-btn-sm ms-btn-secondary"
                disabled={fromName.trim() === "" || rename.isPending}
                onClick={saveName}
              >
                <BtnSpinner on={rename.isPending} />
                {t("edit.save")}
              </button>
            </div>
          ) : null}
          {rename.error ? (
            <div className="ms-field-error" style={{ margin: 0 }}>
              {nameReviewError(t, rename.error)?.text ?? rename.error.message}
            </div>
          ) : null}
        </div>
        <AddressField
          id="send-to"
          name="to"
          inboxId={inboxId}
          value={to}
          onChange={(value) => edit({ to: value })}
          disabled={send.isPending}
          action={
            copies ? null : <CopyLink onClick={() => setCopies(true)} disabled={send.isPending} />
          }
        />
        {copies ? (
          <CopyFields
            idPrefix="send"
            inboxId={inboxId}
            cc={cc}
            bcc={bcc}
            onCc={(value) => edit({ cc: value })}
            onBcc={(value) => edit({ bcc: value })}
            disabled={send.isPending}
          />
        ) : null}
        <div className="ms-field">
          <label htmlFor="send-subject">{t("compose.subject")}</label>
          <input
            id="send-subject"
            className="ms-input"
            style={{ width: "100%" }}
            value={subject}
            maxLength={2000}
            disabled={send.isPending}
            onChange={(event) => edit({ subject: event.target.value })}
          />
        </div>
        <div className="ms-field">
          {/* biome-ignore lint/a11y/noLabelWithoutControl: a caption; the editor below carries the same name, and a contenteditable can't be a label's control */}
          <label>{t("compose.message")}</label>
          <MessageEditor
            key={seed}
            value={{ document: null, html }}
            compact={{
              placeholder: t("compose.messagePlaceholder"),
              ariaLabel: t("compose.message"),
              onSubmit: submit,
              autoFocus: seed > 0,
            }}
            onChange={(change) => edit({ html: change.html ?? "" })}
          />
          {draft.recovered ? (
            // Either answer takes the banner away, so focus goes on to the editor.
            <DraftBanner
              savedAt={draft.recovered.savedAt}
              onRestore={() => {
                const saved = draft.recovered?.data;
                if (!saved) return;
                setMail(saved);
                setCopies(saved.cc.length + saved.bcc.length > 0);
                setSeed((n) => n + 1);
                draft.acceptRecovered();
              }}
              onDiscard={() => {
                draft.discardRecovered();
                setSeed((n) => n + 1);
              }}
            />
          ) : null}
        </div>
        <SignatureNote signature={inbox.signature} />
        <AttachmentPicker attached={attached} disabled={pending} />
        <div
          style={{
            border: "1px solid var(--ms-line)",
            borderRadius: "var(--ms-r-input)",
            padding: "10px 12px",
            display: "grid",
            gap: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              fontSize: "var(--ms-fs-badge)",
              color: "var(--ms-muted)",
            }}
          >
            <span>{t("compose.checks.title")}</span>
            <span className="ms-mono" style={{ color: "var(--ms-muted)" }}>
              {t("compose.checks.count", { n: worth, total: checks.length })}
            </span>
          </div>
          {rows.map((row) => (
            <div
              key={row.key}
              style={{
                display: "flex",
                alignItems: "baseline",
                gap: 8,
                fontSize: "var(--ms-fs-label)",
                lineHeight: 1.4,
              }}
            >
              <StatusDot color={TONE_COLOR[row.tone]} />
              <span style={{ color: "var(--ms-bone)" }}>
                {row.text}
                {row.hint ? <span style={{ color: "var(--ms-muted)" }}> {row.hint}</span> : null}
              </span>
            </div>
          ))}
        </div>
        {send.error || unreadable ? (
          <div className="ms-field-error" style={{ margin: 0 }}>
            {unreadable ? t("compose.fileUnreadable") : send.error?.message}
          </div>
        ) : null}
        <ModalFooter>
          <button type="button" className="ms-btn ms-btn-secondary" onClick={close}>
            {common("cancel")} <span className="ms-keycap">Esc</span>
          </button>
          {/* One item, so on a phone the pair shares the row and only Send grows in it. */}
          <span style={{ display: "flex", gap: 10 }}>
            {inbox.shared ? null : (
              <SendLater disabled={!sendable || to.length === 0} onPick={submit} />
            )}
            <button
              ref={sendRef}
              type="submit"
              className="ms-btn ms-btn-primary"
              style={{ flexGrow: 1 }}
              disabled={!sendable}
              // Focus moves on the click, not before it: a recipient joining as the
              // button goes down resizes the dialog and moves the button away.
              onMouseDown={(event) => event.preventDefault()}
            >
              <BtnSpinner on={pending} />
              {t("compose.send")} <ConfirmKeycap />
            </button>
          </span>
        </ModalFooter>
      </form>
    </Modal>
  );
}
