"use client";

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { DotParts } from "@/components/dot-parts";
import {
  ArchiveIcon,
  FolderInputIcon,
  InboxIcon,
  RestoreIcon,
  SpamIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons/mail-icons";
import { MailFrame, MailText } from "@/components/mail-frame";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { PopoverMenu } from "@/components/popover-menu";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { BtnSpinner } from "@/components/spinner";
import { StatusBadge } from "@/components/status-badge";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { WarnCard } from "@/components/warn-card";
import { authenticatedSender } from "@/lib/auth-result";
import { isForwardSubject } from "@/lib/email-preview";
import { addrSpec, formatBytes, formatRelative, mailDomain, senderName } from "@/lib/format";
import { htmlToText, textAsHtml } from "@/lib/html";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { useEscape } from "@/lib/use-escape";
import { useRefreshInboxUnread } from "@/lib/use-inbox-unread";
import { StateCard } from "../../emails/list-parts";
import {
  AttachmentPicker,
  approvalReasonWords,
  confirmDiscard,
  heldWhy,
  holdOf,
  type InboundScreening,
  type InboxDetail,
  messageHref,
  QuarantinedBadge,
  ReleasedBadge,
  replyTarget,
  SuspiciousBadge,
  type ThreadMessage,
  TrustBadge,
  useAttachedFiles,
} from "../parts";
import { ReleaseButton } from "../release-dialog";
import { ReplyComposer } from "./composers";
import { LabelBadge, LabelsMenu } from "./labels";

const MOVE_TO = ["inbox", "archive", "spam", "trash"] as const;
const FOLDER_ICONS: Record<(typeof MOVE_TO)[number], React.ReactNode> = {
  inbox: <InboxIcon />,
  archive: <ArchiveIcon />,
  spam: <SpamIcon />,
  trash: <TrashIcon />,
};
// Longhands, not the border shorthand: when a card's own borderColor goes away,
// React clears it to "", which would leave the shorthand's border in currentColor.
const card: React.CSSProperties = {
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--ms-line)",
  borderRadius: 12,
  background: "var(--ms-panel)",
  padding: "14px 16px",
};
const muted: React.CSSProperties = { fontSize: 12, color: "var(--ms-muted)" };

export function ThreadPane({
  inbox,
  threadId,
  onClose,
}: {
  inbox: InboxDetail;
  threadId: string;
  onClose: () => void;
}) {
  const t = useTranslations("inboxes");
  const router = useRouter();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const refreshUnread = useRefreshInboxUnread();
  const ref = { inboxId: inbox.id, threadId };
  const thread = useQuery(trpc.inboxes.threads.get.queryOptions(ref, { retry: false }));
  const messages = useInfiniteQuery(
    trpc.inboxes.threads.emails.infiniteQueryOptions(
      { ...ref, limit: 50 },
      { getNextPageParam: (page) => page.nextCursor },
    ),
  );
  const drafts = useQuery(trpc.inboxes.drafts.list.queryOptions({ inboxId: inbox.id, limit: 100 }));
  const labels = useQuery(trpc.inboxes.labels.list.queryOptions({ inboxId: inbox.id }));
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.inboxes.threads.pathKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.inboxes.drafts.pathKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.inboxes.get.queryKey({ id: inbox.id }) });
    refreshUnread();
  };
  const update = useMutation(
    trpc.inboxes.threads.update.mutationOptions({
      onSuccess: refresh,
      onError: (error) => toast(error.message, "danger"),
    }),
  );
  const unread = thread.data?.read === false;
  const { mutate } = update;
  // In a people inbox opening a thread reads it, as a mail client does. In an
  // agent inbox unread is the agent's queue of mail to handle, so a person
  // looking leaves it be; a support view reads without writing.
  useEffect(() => {
    if (unread && inbox.kind === "human" && !inbox.expired && !isReadOnly()) {
      mutate({ inboxId: inbox.id, threadId, read: true });
    }
  }, [unread, inbox.kind, inbox.expired, inbox.id, threadId, mutate]);
  // Stacked under the list (a phone), the opened thread would start below the fold.
  const paneRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const pane = paneRef.current;
    const list = pane?.previousElementSibling;
    if (pane && list && pane.getBoundingClientRect().top >= list.getBoundingClientRect().bottom) {
      pane.scrollIntoView({ block: "start", behavior: "auto" });
    }
  }, []);
  // Focus inside the pane would fall to the page as it goes: it moves to the
  // thread's row, or to the row beside it when the thread is leaving the list,
  // or to the folder's button when there is no row.
  const closePane = (leaving: boolean) => {
    const pane = paneRef.current;
    if (pane?.contains(document.activeElement)) {
      const row = pane.previousElementSibling?.querySelector('[aria-current="true"]');
      const item = row?.closest("li");
      const next = leaving
        ? (item?.nextElementSibling ?? item?.previousElementSibling)?.querySelector(
            ".ms-thread-open",
          )
        : row;
      const folder = pane.closest(".ms-threads")?.querySelector('.ms-tabs [aria-pressed="true"]');
      ((next ?? folder) as HTMLElement | null | undefined)?.focus();
    }
    onClose();
  };
  const close = () => closePane(false);
  // The ✕ goes with its badge: focus on it moves to a neighbour's ✕, else to the Labels menu.
  const removeLabel = (labelId: string, button: HTMLElement) => {
    if (document.activeElement === button) {
      const all = [...(button.parentElement?.parentElement?.querySelectorAll("button") ?? [])];
      const at = all.indexOf(button as HTMLButtonElement);
      (
        all[at + 1] ??
        all[at - 1] ??
        paneRef.current?.querySelector<HTMLElement>('[role="combobox"]')
      )?.focus();
    }
    update.mutate({ ...ref, removeLabelId: labelId });
  };
  // A draft being edited is held nowhere else: Esc leaves the pane open with it.
  useEscape(() => {
    if (!paneRef.current?.querySelector("textarea, [data-draft-editing]")) close();
  });
  const moveTo = (folder: (typeof MOVE_TO)[number]) =>
    update.mutate(
      { ...ref, folder },
      {
        // The thread has left the list beside it, so the pane goes too.
        onSuccess: () => {
          toast(t("movedTo", { folder }));
          closePane(true);
        },
      },
    );

  if (thread.isError) {
    return (
      <StateCard
        tone="error"
        headline={t("threadError")}
        actionLabel={t("close")}
        onAction={close}
      />
    );
  }
  const items = messages.data?.pages.flatMap((page) => page.items) ?? [];
  const pending = (drafts.data?.items ?? []).filter(
    (draft) => draft.thread_id === threadId && draft.status === "pending_approval",
  );
  // Messages load oldest first: the newest is known once the last page is in.
  const newest = messages.hasNextPage ? undefined : items[items.length - 1];
  const target = messages.hasNextPage ? undefined : replyTarget(items);
  const summary = thread.data;
  const labelIds = summary?.labels.map((label) => label.id) ?? [];

  return (
    <section ref={paneRef} style={{ display: "grid", gap: 10, alignContent: "start" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <h2
          className="ms-display"
          style={{
            fontSize: "var(--ms-fs-h2)",
            margin: 0,
            color: "var(--ms-bone)",
            flex: "1 1 14rem",
          }}
        >
          {summary ? (summary.subject ?? t("noSubject")) : <Skeleton width={220} height={18} />}
        </h2>
        {summary ? (
          <>
            {/* An expired inbox is read-only; each message keeps its own link. */}
            {inbox.expired ? null : (
              <>
                {summary.folder === "spam" || summary.folder === "trash" ? (
                  <button
                    type="button"
                    className="ms-btn ms-btn-secondary"
                    disabled={update.isPending}
                    onClick={() => moveTo("inbox")}
                  >
                    {summary.folder === "spam" ? <InboxIcon /> : <RestoreIcon />}
                    {t(summary.folder === "spam" ? "notSpam" : "restore")}
                  </button>
                ) : null}
                <PopoverMenu
                  label={t("moveTo")}
                  ariaLabel={t("moveTo")}
                  align="left"
                  triggerGlyph={<FolderInputIcon />}
                  items={MOVE_TO.filter((folder) => folder !== summary.folder).map((folder) => ({
                    label: t(`folder.${folder}`),
                    icon: FOLDER_ICONS[folder],
                    onSelect: () => moveTo(folder),
                  }))}
                />
                {/* ponytail: the ✓ follows the refetch, so a second toggle of one label
                    before it lands repeats the first; keep a pending value if that bites. */}
                <LabelsMenu
                  inboxId={inbox.id}
                  labels={labels.data ?? []}
                  value={labelIds}
                  onChange={(next) => {
                    // A pick toggles one row: the id that differs says which, and how.
                    const added = next.find((id) => !labelIds.includes(id));
                    const removed = labelIds.find((id) => !next.includes(id));
                    if (added) update.mutate({ ...ref, labelId: added });
                    else if (removed) update.mutate({ ...ref, removeLabelId: removed });
                  }}
                  // A label made here goes on the open thread at once.
                  onCreated={(label) => update.mutate({ ...ref, labelId: label.id })}
                />
                <PopoverMenu
                  boxed
                  ariaLabel={t("more")}
                  items={[
                    {
                      label: t(summary.read ? "markUnread" : "markRead"),
                      onSelect: () =>
                        update.mutate(
                          { ...ref, read: !summary.read },
                          // Back to the list, as a mail client does; left open, a
                          // people inbox would read the thread again at once.
                          summary.read ? { onSuccess: close } : undefined,
                        ),
                    },
                    ...(newest
                      ? [
                          {
                            label: t("openEmail"),
                            onSelect: () => router.push(messageHref(newest)),
                          },
                        ]
                      : []),
                  ]}
                />
              </>
            )}
          </>
        ) : null}
        <Tooltip inline focusableChild text={t("close")}>
          <button
            type="button"
            className="ms-btn ms-btn-icon"
            aria-label={t("close")}
            onClick={close}
          >
            <XIcon />
          </button>
        </Tooltip>
      </div>
      {summary && summary.labels.length > 0 ? (
        <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {summary.labels.map((label) => (
            <LabelBadge
              key={label.id}
              label={label}
              {...(inbox.expired
                ? {}
                : { onRemove: (button: HTMLElement) => removeLabel(label.id, button) })}
            />
          ))}
        </span>
      ) : null}

      {messages.isPending ? (
        <div style={card}>
          <Skeleton width="60%" />
        </div>
      ) : (
        items.map((message) => (
          <MessageCard key={message.id} message={message} inbox={inbox} onChange={refresh} />
        ))
      )}
      {messages.hasNextPage ? (
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          style={{ justifySelf: "start" }}
          disabled={messages.isFetchingNextPage}
          onClick={() => messages.fetchNextPage()}
        >
          {t("newerMessages")}
        </button>
      ) : null}

      {pending.map((draft) => (
        <DraftCard
          key={draft.id}
          inboxId={inbox.id}
          draftId={draft.id}
          reasons={draft.approval_reasons}
          onChange={refresh}
        />
      ))}

      {target && !inbox.expired ? (
        <ReplyComposer inbox={inbox} threadId={threadId} target={target} onSent={refresh} />
      ) : null}
    </section>
  );
}

export function MessageCard({
  message,
  inbox,
  onChange,
}: {
  message: ThreadMessage;
  inbox: InboxDetail;
  onChange: () => void;
}) {
  const t = useTranslations("inboxes");
  const inbound = message.direction === "inbound";
  const verdict = inbound ? message.screening.verdict : null;
  const held = verdict === "quarantined";
  const releasedAt = inbound && verdict === "released" ? message.screening.released_at : null;
  // A forward's quoted original is what the sender wants read.
  const forward = isForwardSubject(message.subject);
  return (
    <article style={held ? { ...card, borderColor: "var(--ms-danger-border)" } : card}>
      <header style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600, color: "var(--ms-bone)" }}>{senderName(message.from)}</span>
        <span className="ms-mono" style={muted}>
          {addrSpec(message.from)}
        </span>
        {inbound ? (
          <>
            <TrustBadge trust={message.screening.sender_trust} />
            {held ? <QuarantinedBadge reason={message.screening.quarantine_reason} /> : null}
            {releasedAt ? (
              <ReleasedBadge screening={message.screening} releasedAt={releasedAt} />
            ) : null}
            {inbox.kind === "agent" && verdict === "suspicious" ? (
              <SuspiciousBadge
                injection={message.screening.injection_score}
                phishing={message.screening.phishing_score}
              />
            ) : null}
            {message.screening.hidden_text_removed ? (
              <span className="ms-badge ms-badge-warn">{t("message.hiddenText")}</span>
            ) : null}
          </>
        ) : (
          <StatusBadge status={message.status} />
        )}
        <span style={{ ...muted, marginLeft: "auto" }}>
          <RelativeTime date={message.received_at} />
        </span>
      </header>
      {inbound && held ? (
        <HeldNotice kind={inbox.kind} screening={message.screening} />
      ) : verdict === "pending" ? (
        <p style={{ margin: "10px 0 0", fontSize: 13, color: "var(--ms-muted)" }}>
          {t("message.screening")}
        </p>
      ) : inbound && message.screening.warning ? (
        <WarnCard>{t(`warning.${message.screening.warning}`)}</WarnCard>
      ) : null}
      {/* Held mail keeps its text, whole: it is read to decide on a release. */}
      {message.html && !held ? (
        <MailFrame
          html={message.html}
          title={t("mail.title", { name: senderName(message.from) })}
          domain={mailDomain(addrSpec(message.from))}
          authenticated={inbound && authenticatedSender(message.screening.sender_trust)}
          foldQuote={!forward}
        />
      ) : message.text ? (
        <MailText text={message.text} foldQuote={!held && !forward} />
      ) : null}
      <AttachmentList attachments={message.attachments} />
      {/* Release comes after the text it is decided on, never before it. */}
      {held ? (
        <footer
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            marginTop: 12,
            paddingTop: 12,
            borderTop: "1px solid var(--ms-line)",
          }}
        >
          <Link href={messageHref(message)} className="ms-link" style={{ fontSize: 12.5 }}>
            {t("openEmail")}
          </Link>
          <span style={{ marginLeft: "auto" }}>
            <ReleaseButton
              kind={inbox.kind}
              target={{ inboxId: inbox.id, emailId: message.id }}
              disabled={inbox.expired}
              onChange={onChange}
            />
          </span>
        </footer>
      ) : (
        <Link
          href={messageHref(message)}
          className="ms-link"
          style={{ display: "inline-block", marginTop: 10, fontSize: 12.5 }}
        >
          {t("openEmail")}
        </Link>
      )}
    </article>
  );
}

/** The held card's notice: who can't see the mail yet, then the risk and the screening's reasons. */
function HeldNotice({
  kind,
  screening,
}: {
  kind: InboxDetail["kind"];
  screening: InboundScreening;
}) {
  const t = useTranslations("inboxes");
  const why = heldWhy(t, holdOf(screening), false);
  return (
    <div style={{ marginTop: 10, display: "grid", gap: 3 }}>
      <p style={{ margin: 0, fontSize: 13, color: "var(--ms-danger)" }}>
        {t("message.quarantined", { kind })}
      </p>
      {why ? (
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: "var(--ms-muted)" }}>
          <DotParts text={why} />
        </p>
      ) : null}
    </div>
  );
}

/** A message's files: links to download received ones, names alone where there is none to give. */
function AttachmentList({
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
    <ul style={{ margin: "10px 0 0", padding: 0, listStyle: "none", ...muted }}>
      {attachments.map((attachment) => (
        <li key={attachment.id} className="ms-mono">
          {attachment.filename ?? t("detail.unnamed")}
          {attachment.size !== null ? ` · ${formatBytes(attachment.size)}` : ""}
        </li>
      ))}
    </ul>
  );
}

/** A send held for approval: read, edited, approved or discarded. */
export function DraftCard({
  inboxId,
  draftId,
  reasons,
  onChange,
  envelope = false,
}: {
  inboxId: string;
  draftId: string;
  reasons: string[];
  onChange: () => void;
  /** Show whom it goes to, where no thread around the card says so. */
  envelope?: boolean;
}) {
  const t = useTranslations("inboxes");
  const locale = useLocale();
  const trpc = useTRPC();
  const draft = useQuery(trpc.inboxes.drafts.get.queryOptions({ inboxId, draftId }));
  const [editing, setEditing] = useState<string | null>(null);
  // The stored files' bytes never reach the browser, so a change replaces them all.
  const [dropFiles, setDropFiles] = useState(false);
  const attached = useAttachedFiles();
  const [unreadable, setUnreadable] = useState(false);
  const fail = (error: { message: string }) => toast(error.message, "danger");
  const approve = useMutation(
    trpc.inboxes.drafts.approve.mutationOptions({
      onSuccess: (result) => {
        toast(result.kind === "sent" ? t("compose.sent") : t("compose.drafted"));
        onChange();
      },
      onError: fail,
    }),
  );
  const reject = useMutation(
    trpc.inboxes.drafts.reject.mutationOptions({ onSuccess: onChange, onError: fail }),
  );
  const save = useMutation(
    trpc.inboxes.drafts.update.mutationOptions({
      onSuccess: () => {
        setEditing(null);
        setDropFiles(false);
        attached.clear();
        onChange();
      },
      onError: fail,
    }),
  );
  const busy = approve.isPending || reject.isPending || save.isPending || attached.reading;
  const body = draft.data?.text ?? "";
  const editingText = editing === null ? "" : htmlToText(editing);
  const stored = draft.data?.attachments ?? [];
  const saveDraft = (html: string) => {
    setUnreadable(false);
    attached.read().then(
      (attachments) =>
        save.mutate({
          inboxId,
          draftId,
          patch: {
            html,
            text: htmlToText(html),
            ...(attachments ? { attachments } : dropFiles ? { attachments: null } : {}),
          },
        }),
      () => setUnreadable(true),
    );
  };
  return (
    <article style={{ ...card, borderColor: "var(--ms-warn-border)" }}>
      <header style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
        <span style={{ fontWeight: 600, color: "var(--ms-warn)" }}>{t("draft.title")}</span>
        <span style={muted}>{approvalReasonWords(t, reasons)}</span>
        {draft.data ? (
          <span style={{ ...muted, marginLeft: "auto" }}>
            {t("draft.created", { time: formatRelative(draft.data.created_at, locale) })}
          </span>
        ) : null}
      </header>
      {envelope && draft.data ? (
        <div className="ms-mono" style={{ ...muted, marginTop: 8, display: "grid", gap: 2 }}>
          {(["to", "cc", "bcc"] as const).map((field) => {
            const addresses = draft.data[field] ?? [];
            return addresses.length > 0 ? (
              <span key={field} style={{ overflowWrap: "anywhere" }}>
                {t(`draft.${field}`, { addresses: addresses.join(", ") })}
              </span>
            ) : null;
          })}
        </div>
      ) : null}
      {editing !== null ? (
        <div data-draft-editing style={{ marginTop: 10 }}>
          <MessageEditor
            value={{ document: null, html: editing }}
            compact={{
              placeholder: t("compose.replyPlaceholder"),
              ariaLabel: t("compose.message"),
              onSubmit: () => {
                if (!busy && editingText !== "") saveDraft(editing);
              },
              autoFocus: true,
              disabled: busy,
            }}
            onChange={(change) => setEditing(change.html ?? "")}
          />
        </div>
      ) : (
        <p style={{ margin: "10px 0 0", fontSize: 13.5, whiteSpace: "pre-wrap", lineHeight: 1.55 }}>
          {draft.isPending ? <Skeleton width="70%" /> : body}
        </p>
      )}
      {editing === null || (stored.length > 0 && !dropFiles) ? (
        <AttachmentList attachments={stored} />
      ) : null}
      {editing !== null ? (
        <div style={{ marginTop: 8 }}>
          {stored.length > 0 && !dropFiles ? (
            <button
              type="button"
              className="ms-btn ms-btn-sm ms-btn-ghost"
              disabled={busy}
              onClick={() => setDropFiles(true)}
            >
              {t("draft.removeFiles")}
            </button>
          ) : (
            <AttachmentPicker attached={attached} disabled={busy} />
          )}
          {unreadable ? (
            <div className="ms-field-error" style={{ margin: "6px 0 0" }}>
              {t("compose.fileUnreadable")}
            </div>
          ) : null}
        </div>
      ) : null}
      <span style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <button
          type="button"
          className="ms-btn ms-btn-destructive"
          disabled={busy}
          onClick={async () => {
            if (await confirmDiscard(t, 1)) reject.mutate({ inboxId, draftId });
          }}
        >
          {t("draft.discard")}
        </button>
        {editing === null ? (
          <button
            type="button"
            className="ms-btn ms-btn-secondary"
            disabled={busy || draft.isPending}
            onClick={() => setEditing(draft.data?.html || textAsHtml(body))}
          >
            {t("draft.edit")}
          </button>
        ) : (
          <button
            type="button"
            className="ms-btn ms-btn-secondary"
            disabled={busy || editingText === ""}
            onClick={() => saveDraft(editing)}
          >
            {t("draft.save")}
          </button>
        )}
        <button
          type="button"
          className="ms-btn ms-btn-primary"
          disabled={busy || editing !== null}
          onClick={() => approve.mutate({ inboxId, draftId })}
        >
          <BtnSpinner on={approve.isPending} />
          {t("draft.approve")}
        </button>
      </span>
    </article>
  );
}
