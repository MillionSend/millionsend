"use client";

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { DotParts } from "@/components/dot-parts";
import {
  ClockIcon,
  FolderInputIcon,
  ForwardIcon,
  InboxIcon,
  ReplyIcon,
  RestoreIcon,
  XIcon,
} from "@/components/icons/mail-icons";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { PopoverMenu } from "@/components/popover-menu";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { BtnSpinner } from "@/components/spinner";
import { StatusBadge } from "@/components/status-badge";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { WarnCard } from "@/components/warn-card";
import { isForwardSubject } from "@/lib/email-preview";
import { addrSpec, formatDayTime, formatRelative, senderName } from "@/lib/format";
import { htmlToText, textAsHtml } from "@/lib/html";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { useEscape } from "@/lib/use-escape";
import { useRefreshInboxUnread } from "@/lib/use-inbox-unread";
import { StateCard } from "../../emails/list-parts";
import {
  AttachmentList,
  AttachmentPicker,
  approvalReasonWords,
  confirmDiscard,
  FOLDER_ICONS,
  heldWhy,
  holdOf,
  type InboundScreening,
  type InboxDetail,
  MessageBody,
  MOVE_TO,
  type MoveFolder,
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
import { ForwardComposer, type ForwardMode, ReplyComposer } from "./composers";
import { LabelBadge, LabelsMenu } from "./labels";

// Longhands, not the border shorthand: when a card's own borderColor goes away,
// React clears it to "", which would leave the shorthand's border in currentColor.
const card: React.CSSProperties = {
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: "var(--ms-line)",
  borderRadius: 12,
  background: "var(--ms-panel)",
  padding: "14px 16px",
  // A long address or file name is cut or wrapped, never widening the pane.
  minWidth: 0,
};
const muted: React.CSSProperties = { fontSize: 12, color: "var(--ms-muted)" };
const notice: React.CSSProperties = {
  margin: "10px 0 0",
  fontSize: 13,
  color: "var(--ms-muted)",
};

/**
 * What a message offers: held mail waits for its release, malware is never
 * passed on, and a send that is canceled or still waits has reached no one to
 * write to again.
 */
function offersOf(message: ThreadMessage): { reply: boolean; forward: boolean } {
  if (message.direction === "outbound") {
    return { reply: message.scheduled_at === null && message.status !== "canceled", forward: true };
  }
  const { verdict } = message.screening;
  const held = verdict === "pending" || verdict === "quarantined";
  return { reply: !held, forward: !held && message.virus_verdict !== "fail" };
}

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
  // The message picked to answer; none means the thread's own reply target.
  const [answering, setAnswering] = useState<string | null>(null);
  const [forwarding, setForwarding] = useState<{
    message: ThreadMessage;
    mode: ForwardMode;
  } | null>(null);
  // Goes up each time a click asks to write: the composer then takes focus.
  const [focusAt, setFocusAt] = useState(0);
  const answer = (message: ThreadMessage) => {
    setAnswering(message.id);
    setForwarding(null);
    setFocusAt((n) => n + 1);
  };
  const forward = (message: ThreadMessage, mode: ForwardMode) => {
    setForwarding({ message, mode });
    setFocusAt((n) => n + 1);
  };
  const items = messages.data?.pages.flatMap((page) => page.items) ?? [];
  // Messages load oldest first: the newest is known once the last page is in.
  const newest = messages.hasNextPage ? undefined : items[items.length - 1];
  const target =
    items.find((message) => message.id === answering) ??
    (messages.hasNextPage ? undefined : replyTarget(items));
  // The reply box under it takes focus as it shows again; with none, the forwarded card does.
  const closeForward = () => {
    setForwarding(null);
    if (target || !forwarding) return;
    setFocusAt(0);
    paneRef.current
      ?.querySelector<HTMLElement>(
        `[data-message="${CSS.escape(forwarding.message.id)}"] [aria-haspopup="menu"]`,
      )
      ?.focus();
  };
  // Esc closes the innermost thing, and nothing that holds what someone wrote.
  useEscape(() => {
    const writing = (within: string) =>
      paneRef.current?.querySelector(`${within}[data-draft-editing]`);
    if (forwarding) {
      if (!writing("section")) closeForward();
    } else if (!writing("")) close();
  });
  const moveTo = (folder: MoveFolder) => {
    // A thread can't be moved back to Sent, so one that came from there has no Undo.
    const from = MOVE_TO.find((name) => name === thread.data?.folder);
    update.mutate(
      { ...ref, folder },
      {
        // The thread has left the list beside it, so the pane goes too.
        onSuccess: () => {
          toast(
            t("movedTo", { folder }),
            "success",
            from && {
              label: t("undo"),
              onSelect: () => update.mutate({ ...ref, folder: from }),
            },
          );
          closePane(true);
        },
      },
    );
  };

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
  const pending = (drafts.data?.items ?? []).filter(
    (draft) => draft.thread_id === threadId && draft.status === "pending_approval",
  );
  const canSend = !inbox.expired && !isReadOnly();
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
          <MessageCard
            key={message.id}
            message={message}
            inbox={inbox}
            onChange={refresh}
            {...(canSend
              ? {
                  onReply: () => answer(message),
                  onForward: (mode: ForwardMode) => forward(message, mode),
                }
              : {})}
          />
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

      {forwarding && canSend ? (
        <ForwardComposer
          key={forwarding.message.id}
          inbox={inbox}
          threadId={threadId}
          message={forwarding.message}
          mode={forwarding.mode}
          onMode={(mode) => setForwarding({ ...forwarding, mode })}
          focusAt={focusAt}
          closeLabel={t(target ? "compose.backToReply" : "close")}
          onClose={closeForward}
          onSent={() => {
            refresh();
            closeForward();
          }}
        />
      ) : null}
      {target && canSend ? (
        // Kept under a forward, so a half-written reply is still there after it.
        <div hidden={forwarding !== null}>
          <ReplyComposer
            inbox={inbox}
            threadId={threadId}
            target={target}
            focusAt={forwarding ? 0 : focusAt}
            onSent={() => {
              // With newer messages still to load there is no other target to go back to.
              if (!messages.hasNextPage) setAnswering(null);
              refresh();
            }}
            onForward={offersOf(target).forward ? () => forward(target, "inline") : undefined}
          />
        </div>
      ) : null}
    </section>
  );
}

export function MessageCard({
  message,
  inbox,
  onChange,
  onReply,
  onForward,
}: {
  message: ThreadMessage;
  inbox: InboxDetail;
  onChange: () => void;
  /** Answers this message; absent where nothing can be sent. */
  onReply?: () => void;
  onForward?: (mode: ForwardMode) => void;
}) {
  const t = useTranslations("inboxes");
  const router = useRouter();
  const inbound = message.direction === "inbound";
  const verdict = inbound ? message.screening.verdict : null;
  const held = verdict === "quarantined";
  const releasedAt = inbound && verdict === "released" ? message.screening.released_at : null;
  const forwarded = !inbound && message.forward_of !== null;
  // A forward's quoted original is what the sender wants read.
  const forward = forwarded || isForwardSubject(message.subject);
  const offers = offersOf(message);
  const source = inbound ? message.raw_url : null;
  const files = [
    ...(inbound && offers.forward && onForward
      ? [{ label: t("message.forwardFile"), onSelect: () => onForward("attachment") }]
      : []),
    ...(source
      ? [{ label: t("detail.downloadRaw"), onSelect: () => window.location.assign(source) }]
      : []),
  ];
  return (
    <article
      data-message={message.id}
      style={held ? { ...card, borderColor: "var(--ms-danger-border)" } : card}
    >
      <header style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600, color: "var(--ms-bone)" }}>{senderName(message.from)}</span>
        {inbound ? (
          <span className="ms-mono" style={muted}>
            {addrSpec(message.from)}
          </span>
        ) : (
          <SentTo message={message} />
        )}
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
          <>
            {forwarded ? (
              <span className="ms-badge ms-badge-neutral">{t("message.forwarded")}</span>
            ) : null}
            <StatusBadge status={message.status} />
          </>
        )}
        <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span style={{ ...muted, whiteSpace: "nowrap" }}>
            <RelativeTime date={message.received_at} />
          </span>
          <span style={{ display: "inline-flex", margin: "-4px -8px -4px -4px" }}>
            {offers.reply && onReply ? (
              <CardAction label={t("detail.reply")} onClick={onReply}>
                <ReplyIcon size={15} />
              </CardAction>
            ) : null}
            {offers.forward && onForward ? (
              <CardAction label={t("detail.forward")} onClick={() => onForward("inline")}>
                <ForwardIcon size={15} />
              </CardAction>
            ) : null}
            <PopoverMenu
              ariaLabel={t("message.actions")}
              items={[
                ...files,
                ...(files.length > 0 ? [null] : []),
                { label: t("openEmail"), onSelect: () => router.push(messageHref(message)) },
              ]}
            />
          </span>
        </span>
      </header>
      {inbound && held ? (
        <HeldNotice kind={inbox.kind} screening={message.screening} />
      ) : verdict === "pending" ? (
        <p style={notice}>{t("message.screening")}</p>
      ) : inbound && message.screening.warning ? (
        <WarnCard>{t(`warning.${message.screening.warning}`)}</WarnCard>
      ) : null}
      {inbound ? null : message.status === "canceled" ? (
        <p style={notice}>{t("message.canceled")}</p>
      ) : message.scheduled_at ? (
        <ScheduledNotice
          inboxId={inbox.id}
          emailId={message.id}
          at={message.scheduled_at}
          onChange={onChange}
        />
      ) : null}
      {/* Held mail keeps its text, whole: it is read to decide on a release. */}
      <MessageBody message={message} foldQuote={!held && !forward} textOnly={held} />
      <AttachmentList attachments={message.attachments} />
      {inbound && message.virus_verdict === "fail" && message.attachments.length > 0 ? (
        <p style={{ ...notice, color: "var(--ms-danger)" }}>{t("downloadsBlocked")}</p>
      ) : null}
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
      ) : null}
    </article>
  );
}

function CardAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip inline focusableChild text={label}>
      <button
        type="button"
        className="ms-menu-trigger-bare"
        style={{ color: "var(--ms-muted)" }}
        aria-label={label}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/** "to ana@example.com +2": whom a sent message went to, all of them in the tooltip. */
function SentTo({ message }: { message: ThreadMessage }) {
  const t = useTranslations("inboxes");
  const others = message.to.length + message.cc.length + message.bcc.length - 1;
  const name = `${addrSpec(message.to[0] ?? "")}${others > 0 ? ` +${others}` : ""}`;
  const line = (
    <span className="ms-mono" style={{ ...muted, overflowWrap: "anywhere" }}>
      {t("message.to", { name })}
    </span>
  );
  if (others <= 0) return line;
  const all = (["to", "cc", "bcc"] as const).flatMap((field) =>
    message[field].length > 0
      ? [t(`draft.${field}`, { addresses: message[field].map(addrSpec).join(", ") })]
      : [],
  );
  return (
    <Tooltip inline text={all.join("\n")}>
      {line}
    </Tooltip>
  );
}

/** When a send still waiting goes out, and the way to stop it. */
function ScheduledNotice({
  inboxId,
  emailId,
  at,
  onChange,
}: {
  inboxId: string;
  emailId: string;
  at: string;
  onChange: () => void;
}) {
  const t = useTranslations("inboxes");
  const locale = useLocale();
  const trpc = useTRPC();
  const button = useRef<HTMLButtonElement>(null);
  // The button goes with the wait: focus on it moves to the card's menu, which stays.
  const done = () => {
    if (document.activeElement === button.current) {
      button.current
        ?.closest("article")
        ?.querySelector<HTMLElement>('[aria-haspopup="menu"]')
        ?.focus();
    }
    onChange();
  };
  const cancel = useMutation(
    trpc.inboxes.cancelScheduled.mutationOptions({
      onSuccess: done,
      onError: (error) => {
        if (error.message !== "already_sent") return toast(error.message, "danger");
        toast(t("message.alreadySent"), "warn");
        done();
      },
    }),
  );
  return (
    <div style={{ ...notice, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <ClockIcon />
      {t("message.scheduled", { time: formatDayTime(at, locale) })}
      {isReadOnly() ? null : (
        <button
          ref={button}
          type="button"
          className="ms-btn ms-btn-sm ms-btn-secondary"
          // Not disabled while it runs, which would drop focus to the page.
          aria-busy={cancel.isPending}
          onClick={() => {
            if (!cancel.isPending) cancel.mutate({ inboxId, emailId });
          }}
        >
          <BtnSpinner on={cancel.isPending} />
          {t("message.cancelScheduled")}
        </button>
      )}
    </div>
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
