"use client";

import { TRASH_RETENTION_DAYS } from "@millionsend/core/inbox-organize";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useDeferredValue, useId, useLayoutEffect, useRef, useState } from "react";
import { RefreshGlyph } from "@/components/icons/nav-icons";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { Spinner } from "@/components/spinner";
import { StatusDot } from "@/components/status-badge";
import { Tooltip } from "@/components/tooltip";
import { senderName } from "@/lib/format";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { oneOf, useUrlState } from "@/lib/url-state";
import { useFillViewport } from "@/lib/use-fill-viewport";
import { INBOX_POLL_MS } from "@/lib/use-inbox-unread";
import { SearchBox, StateCard } from "../../emails/list-parts";
import { type InboxDetail, QuarantinedBadge, SuspiciousBadge, type ThreadRow } from "../parts";
import { LabelBadge } from "./labels";
import {
  ActiveFilters,
  filterInput,
  hasFilters,
  NO_FILTERS,
  ThreadFilterMenu,
  useThreadFilters,
} from "./thread-filters";
import { ThreadPane } from "./thread-pane";

const FOLDERS = ["inbox", "archive", "spam", "sent", "trash"] as const;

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
