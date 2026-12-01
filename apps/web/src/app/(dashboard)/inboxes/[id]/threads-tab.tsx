"use client";

import { TRASH_RETENTION_DAYS } from "@millionsend/core/inbox-organize";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useDeferredValue, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { DotParts } from "@/components/dot-parts";
import { DraftBanner } from "@/components/draft-banner";
import {
  ArchiveIcon,
  FolderInputIcon,
  InboxIcon,
  RestoreIcon,
  SpamIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons/mail-icons";
import { RefreshGlyph } from "@/components/icons/nav-icons";
import { MailFrame, MailText } from "@/components/mail-frame";
import { MessageEditor } from "@/components/maily-editor/lazy";
import { ConfirmKeycap } from "@/components/modal-footer";
import { PopoverMenu } from "@/components/popover-menu";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { BtnSpinner, Spinner } from "@/components/spinner";
import { StatusBadge, StatusDot } from "@/components/status-badge";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { WarnCard } from "@/components/warn-card";
import { authenticatedSender } from "@/lib/auth-result";
import { isForwardSubject } from "@/lib/email-preview";
import { addrSpec, formatBytes, formatRelative, mailDomain, senderName } from "@/lib/format";
import { htmlToText, textAsHtml } from "@/lib/html";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { oneOf, useUrlState } from "@/lib/url-state";
import { useEscape } from "@/lib/use-escape";
import { useFillViewport } from "@/lib/use-fill-viewport";
import { INBOX_POLL_MS, useRefreshInboxUnread } from "@/lib/use-inbox-unread";
import { useLocalDraft } from "@/lib/use-local-draft";
import { SearchBox, StateCard } from "../../emails/list-parts";
import {
  AttachmentPicker,
  approvalReasonWords,
  confirmDiscard,
  FromLine,
  heldWhy,
  holdOf,
  type InboundScreening,
  type InboxDetail,
  messageHref,
  QuarantinedBadge,
  ReleasedBadge,
  type ReplyFromMode,
  replyAllAdds,
  replyTarget,
  SuspiciousBadge,
  type ThreadMessage,
  type ThreadRow,
  TrustBadge,
  useAttachedFiles,
} from "../parts";
import { ReleaseButton } from "../release-dialog";
import { LabelBadge, LabelsMenu } from "./labels";
import {
  ActiveFilters,
  filterInput,
  hasFilters,
  NO_FILTERS,
  ThreadFilterMenu,
  useThreadFilters,
} from "./thread-filters";

const FOLDERS = ["inbox", "archive", "spam", "sent", "trash"] as const;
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

export function ThreadsTab({ inbox }: { inbox: InboxDetail }) {
  const t = useTranslations("inboxes");
  const tc = useTranslations("common");
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [folderParam, setFolder] = useUrlState("folder", "inbox");
  const folder = oneOf(FOLDERS, folderParam, "inbox");
  const [threadId, setThreadId] = useUrlState("thread");
  const [search, setSearch] = useState("");
  // Only a click shows the spinner: the poll below stays quiet.
  const [refreshing, setRefreshing] = useState(false);
  const query = useDeferredValue(search.trim());
  const [filterParams, setFilters] = useThreadFilters();
  const labelList = useQuery(trpc.inboxes.labels.list.queryOptions({ inboxId: inbox.id }));
  const labels = labelList.data ?? [];
  // An unknown label id fails the whole list, and the URL's are untrusted (or
  // deleted since): only the inbox's own go through, once they are known.
  const filters = {
    ...filterParams,
    labels: filterParams.labels.filter((id) => labels.some((label) => label.id === id)),
  };
  const filtersReady = filterParams.labels.length === 0 || !labelList.isPending;
  const filtered = hasFilters(filters);
  const base = { inboxId: inbox.id, folders: [folder], limit: 50, ...filterInput(filters) };
  const splitRef = useRef<HTMLDivElement>(null);
  useFillViewport(splitRef, true);
  // Opening or closing a thread resizes the list, and rows rewrap to one or two
  // lines: the thread's row is held where it was in the list's view.
  const listRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const rowTop = (id: string) => {
    const list = listRef.current;
    const row = list?.querySelector(`[data-thread="${CSS.escape(id)}"]`);
    return list && row ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : null;
  };
  const toggleThread = (id: string, next: string) => {
    const top = rowTop(id);
    anchor.current = top === null ? null : { id, top };
    setThreadId(next);
  };
  const open = Boolean(threadId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on the open/closed switch only
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    const top = held && rowTop(held.id);
    if (held && top !== null && listRef.current) listRef.current.scrollTop += top - held.top;
  }, [open]);
  const listed = useInfiniteQuery(
    trpc.inboxes.threads.list.infiniteQueryOptions(base, {
      getNextPageParam: (page) => page.nextCursor,
      enabled: query === "" && filtersReady,
      // Not under a support view, which counts every read on its grant, nor past
      // the first page, since each loaded page refetches in turn; "Atualizar" covers both.
      refetchInterval: (list) =>
        !isReadOnly() && (list.state.data?.pages.length ?? 1) <= 1 ? INBOX_POLL_MS : false,
    }),
  );
  const searched = useInfiniteQuery(
    trpc.inboxes.threads.search.infiniteQueryOptions(
      { ...base, query },
      { getNextPageParam: (page) => page.nextCursor, enabled: query !== "" && filtersReady },
    ),
  );
  const active = query === "" ? listed : searched;
  const rows: ThreadRow[] = active.data?.pages.flatMap((page) => page.items) ?? [];
  // Side by side the list becomes its own scroller, from its top: the opened row stays in view,
  // also when the page opens on one (?thread=) and its row arrives with the list.
  useLayoutEffect(() => {
    const list = splitRef.current?.firstElementChild;
    if (threadId && !active.isPending && list && getComputedStyle(list).overflowY === "auto") {
      list
        .querySelector('[aria-current="true"]')
        ?.closest("li")
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [threadId, active.isPending]);
  // Everything on screen reloads: the list, the header's counts and an open thread.
  const refresh = () => {
    setRefreshing(true);
    void queryClient
      .invalidateQueries(trpc.inboxes.pathFilter())
      .finally(() => setRefreshing(false));
  };

  return (
    <div className="ms-threads">
      <div
        className="ms-filter-row"
        style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}
      >
        {/* Folders filter the list under them, which is no tabpanel: pressed buttons, not tabs. */}
        <div className="ms-tabs">
          {FOLDERS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={folder === key}
              className={folder === key ? "active" : undefined}
              onClick={() => setFolder(key)}
            >
              {t(`folder.${key}`)}
            </button>
          ))}
        </div>
        <SearchBox value={search} onChange={setSearch} placeholder={t("search")} />
        <ThreadFilterMenu value={filters} labels={labels} onChange={setFilters} />
        <Tooltip inline focusableChild text={tc("refresh")}>
          <button
            type="button"
            className="ms-btn ms-btn-icon"
            aria-label={tc("refresh")}
            onClick={refresh}
          >
            {refreshing ? <Spinner size={14} /> : <RefreshGlyph />}
          </button>
        </Tooltip>
      </div>
      <ActiveFilters value={filters} labels={labels} onChange={setFilters} />
      {folder === "trash" ? (
        <p style={{ margin: "-4px 0 12px", fontSize: 12.5, color: "var(--ms-muted)" }}>
          {t("trashRetention", { days: TRASH_RETENTION_DAYS })}
        </p>
      ) : null}
      <div ref={splitRef} className={open ? "ms-thread-split open" : "ms-thread-split"}>
        <div ref={listRef}>
          {active.isPending ? (
            <ul className="ms-thread-list" aria-hidden="true">
              {["58%", "42%", "66%"].map((width) => (
                <li key={width} className="ms-thread-row">
                  <span className="ms-thread-from">
                    <Skeleton width="70%" height={13} />
                  </span>
                  <span className="ms-thread-subject">
                    <Skeleton width={width} height={13} />
                  </span>
                  <span className="ms-thread-time">
                    <Skeleton width={48} />
                  </span>
                </li>
              ))}
            </ul>
          ) : active.isError ? (
            <StateCard
              tone="error"
              headline={t("threadsError")}
              actionLabel={t("retry")}
              onAction={() => active.refetch()}
            />
          ) : rows.length === 0 ? (
            filtered ? (
              <StateCard
                headline={t("filter.noMatch")}
                actionLabel={t("filter.clear")}
                onAction={() => setFilters(NO_FILTERS)}
              />
            ) : (
              <StateCard headline={t("emptyFolder")} />
            )
          ) : (
            <>
              <ul className="ms-thread-list">
                {rows.map((row) => (
                  <ThreadListRow
                    key={row.id}
                    row={row}
                    agent={inbox.kind === "agent"}
                    sent={folder === "sent"}
                    selected={row.id === threadId}
                    onOpen={() => (open ? setThreadId(row.id) : toggleThread(row.id, row.id))}
                  />
                ))}
              </ul>
              {active.hasNextPage ? (
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
                  <button
                    type="button"
                    className="ms-btn ms-btn-secondary"
                    disabled={active.isFetchingNextPage}
                    onClick={() => active.fetchNextPage()}
                  >
                    {t("loadMore")}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
        {threadId ? (
          // Keyed so a request still in flight for the thread before can't close this one.
          <ThreadPane
            key={threadId}
            inbox={inbox}
            threadId={threadId}
            onClose={() => toggleThread(threadId, "")}
          />
        ) : null}
      </div>
    </div>
  );
}

/** One line per thread; only what asks for action gets a pill. */
export function ThreadListRow({
  row,
  agent,
  sent,
  selected,
  onOpen,
}: {
  row: ThreadRow;
  agent: boolean;
  /** The Sent folder names the recipient: there every sender is this inbox. */
  sent: boolean;
  selected: boolean;
  onOpen: () => void;
}) {
  const t = useTranslations("inboxes");
  const id = useId();
  // An agent's unread is its queue, not the person's: its dot says so.
  const readLabel = t(row.read ? "read" : agent ? "unreadAgent" : "unread");
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row only widens its button's click; keyboard users reach the button
    <li
      className={row.read ? "ms-thread-row" : "ms-thread-row unread"}
      data-thread={row.id}
      onClick={onOpen}
    >
      {/* A hollow ring when read, so every row keeps a mark in the dot column. */}
      <Tooltip inline text={readLabel}>
        <StatusDot
          id={`${id}-dot`}
          {...(row.read ? {} : { color: "var(--ms-bone)" })}
          label={readLabel}
        />
      </Tooltip>
      <span className="ms-thread-from">
        <span id={`${id}-from`} className="ms-thread-name">
          {sent
            ? t("compose.toName", { name: senderName(row.to[0] ?? null) })
            : senderName(row.from) || t("noSender")}
        </span>
        {row.message_count > 1 ? <span className="ms-count">{row.message_count}</span> : null}
      </span>
      <span className="ms-thread-subject">
        {/* Boxless, so the pills stay the subject line's flex items; the button reads them out. */}
        <span id={`${id}-pills`} style={{ display: "contents" }}>
          {row.pending_approval ? (
            <span className="ms-badge ms-badge-warn">{t("badge.draft")}</span>
          ) : null}
          {row.quarantined > 0 ? (
            <QuarantinedBadge reason={row.quarantine_reason} />
          ) : agent && row.suspicious ? (
            <SuspiciousBadge injection={row.injection_score} phishing={row.phishing_score} />
          ) : null}
          {row.labels.map((label) => (
            <LabelBadge key={label.id} label={label} />
          ))}
        </span>
        {/* No handler of its own: its click, Enter's included, bubbles to the row. */}
        <button
          type="button"
          className="ms-thread-open"
          aria-current={selected || undefined}
          aria-labelledby={`${id}-from ${id}-title`}
          aria-describedby={`${id}-dot ${id}-pills`}
        >
          <span className="ms-thread-text">
            <span id={`${id}-title`} className="ms-thread-title">
              {row.subject ?? t("noSubject")}
            </span>
            {row.snippet ? <span className="ms-thread-snippet"> — {row.snippet}</span> : null}
          </span>
        </button>
      </span>
      <span className="ms-thread-time">
        <RelativeTime date={row.received_at} />
      </span>
    </li>
  );
}

function ThreadPane({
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

function AttachmentList({ attachments }: { attachments: ThreadMessage["attachments"] }) {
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

function DraftCard({
  inboxId,
  draftId,
  reasons,
  onChange,
}: {
  inboxId: string;
  draftId: string;
  reasons: string[];
  onChange: () => void;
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

/**
 * Answers `target` (see replyTarget). One instance per thread, since the pane
 * is keyed by thread: a half-written reply stays with the thread it was written in.
 */
function ReplyComposer({
  inbox,
  threadId,
  target,
  onSent,
}: {
  inbox: InboxDetail;
  threadId: string;
  target: ThreadMessage;
  onSent: () => void;
}) {
  const t = useTranslations("inboxes");
  const trpc = useTRPC();
  const [html, setHtml] = useState("");
  // The editor reads its value on mount only: a new nonce reseeds it from html.
  const [nonce, setNonce] = useState(0);
  const reseed = (next: string) => {
    setHtml(next);
    setNonce((n) => n + 1);
  };
  // A send remounts the editor empty; focus goes into the new one, so the
  // keyboard keeps its place. A thread switch remounts this whole composer.
  const [sent, setSent] = useState(false);
  const [pick, setPick] = useState<ReplyFromMode | null>(null);
  const attached = useAttachedFiles();
  const [unreadable, setUnreadable] = useState(false);
  const draft = useLocalDraft({
    storageKey: `ms-draft:inbox-reply:${threadId}`,
    state: html,
    initialState: "",
  });
  const reply = useMutation(
    trpc.inboxes.reply.mutationOptions({
      onSuccess: (result) => {
        toast(result.kind === "sent" ? t("compose.sent") : t("compose.drafted"));
        draft.markSaved("");
        setSent(true);
        setPick(null);
        attached.clear();
        reseed("");
        onSent();
      },
    }),
  );
  const text = htmlToText(html);
  const pending = reply.isPending || attached.reading;
  const ready = text !== "" && !pending;
  const others = replyAllAdds(target, inbox);
  const send = (replyAll: boolean) => {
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
          ...(attachments ? { attachments } : {}),
          ...(pick ? { fromName: pick } : {}),
        }),
      () => setUnreadable(true),
    );
  };
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <FromLine inbox={inbox} pick={pick} onPick={setPick} disabled={pending} />
      <div>
        <MessageEditor
          key={nonce}
          value={{ document: null, html }}
          compact={{
            placeholder: t("compose.replyPlaceholder"),
            ariaLabel: t("compose.message"),
            onSubmit: () => send(false),
            autoFocus: sent,
            disabled: pending,
          }}
          onChange={(change) => setHtml(change.html ?? "")}
        />
        {draft.recovered ? (
          <DraftBanner
            savedAt={draft.recovered.savedAt}
            onRestore={() => {
              const recovered = draft.recovered;
              if (!recovered) return;
              reseed(recovered.data);
              draft.acceptRecovered();
            }}
            onDiscard={draft.discardRecovered}
          />
        ) : null}
      </div>
      <AttachmentPicker attached={attached} disabled={pending} />
      {reply.error || unreadable ? (
        <div className="ms-field-error" style={{ margin: 0 }}>
          {unreadable ? t("compose.fileUnreadable") : reply.error?.message}
        </div>
      ) : null}
      <span style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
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
              onClick={() => send(true)}
            >
              {t("compose.replyAll")}
            </button>
          </Tooltip>
        ) : null}
        <button
          type="button"
          className="ms-btn ms-btn-primary"
          disabled={!ready}
          onClick={() => send(false)}
        >
          <BtnSpinner on={pending} />
          {t("detail.reply")} <ConfirmKeycap />
        </button>
      </span>
    </div>
  );
}
