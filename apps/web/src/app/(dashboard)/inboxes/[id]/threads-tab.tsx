"use client";

import { TRASH_RETENTION_DAYS } from "@millionsend/core/inbox-organize";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useDeferredValue, useId, useLayoutEffect, useRef, useState } from "react";
import {
  FolderInputIcon,
  InboxIcon,
  PaperclipIcon,
  RestoreIcon,
} from "@/components/icons/mail-icons";
import { RefreshGlyph } from "@/components/icons/nav-icons";
import { PopoverMenu } from "@/components/popover-menu";
import { RelativeTime } from "@/components/relative-time";
import { Skeleton } from "@/components/skeleton";
import { Spinner } from "@/components/spinner";
import { StatusDot } from "@/components/status-badge";
import { toast } from "@/components/toast";
import { Tooltip } from "@/components/tooltip";
import { senderName } from "@/lib/format";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { oneOf, useUrlState } from "@/lib/url-state";
import { useFillViewport } from "@/lib/use-fill-viewport";
import { INBOX_POLL_MS } from "@/lib/use-inbox-unread";
import { SearchBox, StateCard } from "../../emails/list-parts";
import {
  FOLDER_ICONS,
  type InboxDetail,
  MOVE_TO,
  type MoveFolder,
  QuarantinedBadge,
  SuspiciousBadge,
  type ThreadRow,
} from "../parts";
import { LabelBadge, LabelsMenu } from "./labels";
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
const quietLine: React.CSSProperties = {
  margin: "-4px 0 12px",
  fontSize: 12.5,
  color: "var(--ms-muted)",
};

interface ThreadPatch {
  folder?: MoveFolder;
  read?: boolean;
  labelId?: string;
}
interface ThreadChange {
  id: string;
  patch: ThreadPatch;
  /** The folder a move takes the thread out of, when it can go back there. */
  back?: MoveFolder | undefined;
}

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
  const searching = query !== "";
  const base = { inboxId: inbox.id, limit: 50, ...filterInput(filters) };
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
  // A bulk run ends after the render that started it: it closes the thread open by then.
  const openThread = useRef(threadId);
  openThread.current = threadId;
  const open = Boolean(threadId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on the open/closed switch only
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    const top = held && rowTop(held.id);
    if (held && top !== null && listRef.current) listRef.current.scrollTop += top - held.top;
  }, [open]);
  const listed = useInfiniteQuery(
    trpc.inboxes.threads.list.infiniteQueryOptions(
      { ...base, folders: [folder] },
      {
        getNextPageParam: (page) => page.nextCursor,
        enabled: !searching && filtersReady,
        // Not under a support view, which counts every read on its grant, nor past
        // the first page, since each loaded page refetches in turn; "Atualizar" covers both.
        refetchInterval: (list) =>
          !isReadOnly() && (list.state.data?.pages.length ?? 1) <= 1 ? INBOX_POLL_MS : false,
      },
    ),
  );
  const searched = useInfiniteQuery(
    trpc.inboxes.threads.search.infiniteQueryOptions(
      { ...base, folders: [...FOLDERS], query },
      { getNextPageParam: (page) => page.nextCursor, enabled: searching && filtersReady },
    ),
  );
  const active = searching ? searched : listed;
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

  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const lastPicked = useRef("");
  const barRef = useRef<HTMLDivElement>(null);
  const scope = JSON.stringify([folder, query, filters]);
  const [pickedIn, setPickedIn] = useState(scope);
  if (scope !== pickedIn) {
    setPickedIn(scope);
    setPicked(new Set());
  }
  const canPick = !inbox.expired && !isReadOnly();
  // A refresh can drop a picked thread; only what is still listed counts.
  const chosen = canPick ? rows.filter((row) => picked.has(row.id)) : [];
  const picking = chosen.length > 0;
  /** With `range`, every row from the last one picked to this one follows it. */
  const pick = (id: string, range: boolean) => {
    const at = rows.findIndex((row) => row.id === id);
    const last = range ? rows.findIndex((row) => row.id === lastPicked.current) : -1;
    const from = last < 0 ? at : last;
    const span = rows.slice(Math.min(from, at), Math.max(from, at) + 1);
    lastPicked.current = id;
    setPicked((prev) => {
      const next = new Set(prev);
      for (const row of span) {
        if (prev.has(id)) next.delete(row.id);
        else next.add(row.id);
      }
      return next;
    });
  };
  /** The pressed folder, or the search box while a search presses none. */
  const focusHeader = () =>
    splitRef.current?.parentElement
      ?.querySelector<HTMLElement>('.ms-filter-row [aria-pressed="true"], .ms-filter-row input')
      ?.focus();
  // Focus in the bar, or in a menu it has open, would fall to the page as the
  // bar goes: it moves to the row picked last, or the nearest one that stays.
  const unpick = (ids: ReadonlySet<string>, leaving = false) => {
    // Threads left picked keep the bar, and the focus in it.
    const bar = chosen.every((row) => ids.has(row.id)) ? barRef.current : null;
    if (bar?.contains(document.activeElement) || bar?.querySelector('[aria-expanded="true"]')) {
      const items = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-thread]") ?? [])];
      const at = items.findIndex((item) => item.dataset.thread === lastPicked.current);
      const nearest = [
        ...items.slice(Math.max(at, 0)),
        ...items.slice(0, Math.max(at, 0)).reverse(),
      ];
      const box = nearest
        .find((item) => !leaving || !ids.has(item.dataset.thread ?? ""))
        ?.querySelector("input");
      if (box) box.focus();
      else focusHeader();
    }
    setPicked((prev) => new Set([...prev].filter((id) => !ids.has(id))));
  };

  const update = useMutation(trpc.inboxes.threads.update.mutationOptions());
  // One thread at a time through the open thread's own procedure, so each goes
  // through every server check; one refresh and one toast sum them up. Answers
  // the ids that failed.
  const updateAll = async (changes: ThreadChange[]) => {
    const done: ThreadChange[] = [];
    const failed = new Set<string>();
    for (const change of changes) {
      try {
        await update.mutateAsync({ inboxId: inbox.id, threadId: change.id, ...change.patch });
        done.push(change);
      } catch {
        failed.add(change.id);
      }
    }
    // Moved away it left the list beside it; marked unread, a people inbox would read it again.
    const opened = done.find((change) => change.id === openThread.current);
    if (opened && (opened.patch.folder || opened.patch.read === false)) toggleThread(opened.id, "");
    void queryClient.invalidateQueries(trpc.inboxes.pathFilter());
    const [to, ...others] = new Set(done.map((change) => change.patch.folder));
    const undo = done.flatMap(({ id, back }) => (back ? [{ id, patch: { folder: back } }] : []));
    toast(
      [
        ...(done.length === 0
          ? []
          : to && others.length === 0
            ? [t("movedCount", { count: done.length, folder: to })]
            : [t("bulk.updated", { count: done.length })]),
        ...(failed.size > 0 ? [t("bulk.failed", { count: failed.size })] : []),
      ].join(" "),
      failed.size > 0 ? "danger" : "success",
      // All or nothing: an Undo that left some threads behind would not say so.
      undo.length > 0 && undo.length === done.length
        ? { label: t("undo"), onSelect: () => void updateAll(undo) }
        : undefined,
    );
    return failed;
  };
  const runBulk = async (patch: ThreadPatch) => {
    if (busy || !picking) return;
    setBusy(true);
    const failed = await updateAll(
      chosen
        .filter((row) => row.folder !== patch.folder)
        .map((row) => ({
          id: row.id,
          patch,
          back: patch.folder && row.folder !== "sent" ? row.folder : undefined,
        })),
    );
    setBusy(false);
    const leaving = patch.folder
      ? !searching
      : patch.read !== undefined && filters.flags.includes(patch.read ? "unread" : "read");
    // What failed stays picked, to try again.
    unpick(new Set(chosen.map((row) => row.id).filter((id) => !failed.has(id))), leaving);
  };
  // The one folder every picked thread is in: a search can mix them.
  const source = chosen.every((row) => row.folder === chosen[0]?.folder) && chosen[0]?.folder;
  const anyUnread = chosen.some((row) => !row.read);
  const bulkBar = picking ? (
    <div
      ref={barRef}
      className="ms-bulk-bar"
      role="toolbar"
      aria-label={t("bulk.bar")}
      aria-busy={busy}
    >
      <Tooltip inline focusableChild text={t("bulk.selectAll")}>
        <input
          type="checkbox"
          className="ms-checkbox"
          aria-label={t("bulk.selectAll")}
          checked={chosen.length === rows.length}
          ref={(el) => {
            if (el) el.indeterminate = chosen.length < rows.length;
          }}
          onChange={() =>
            chosen.length === rows.length
              ? unpick(picked)
              : setPicked(new Set(rows.map((row) => row.id)))
          }
        />
      </Tooltip>
      <span className="ms-bulk-count">{t("bulk.selected", { count: chosen.length })}</span>
      {busy ? <Spinner /> : null}
      <button
        type="button"
        className="ms-menu-trigger-bare"
        aria-label={t("review.bulk.clear")}
        onClick={() => unpick(picked)}
      >
        ✕
      </button>
      <span className="ms-bulk-sep" aria-hidden="true" />
      {source === "spam" || source === "trash" ? (
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          onClick={() => void runBulk({ folder: "inbox" })}
        >
          {source === "spam" ? <InboxIcon /> : <RestoreIcon />}
          {t(source === "spam" ? "notSpam" : "restore")}
        </button>
      ) : null}
      <PopoverMenu
        label={t("moveTo")}
        ariaLabel={t("moveTo")}
        align="left"
        triggerGlyph={<FolderInputIcon />}
        items={MOVE_TO.filter((to) => to !== source).map((to) => ({
          label: t(`folder.${to}`),
          icon: FOLDER_ICONS[to],
          onSelect: () => void runBulk({ folder: to }),
        }))}
      />
      {/* A thread in Sent has no received mail to mark unread. */}
      {anyUnread || source !== "sent" ? (
        <button
          type="button"
          className="ms-btn ms-btn-secondary"
          onClick={() => void runBulk({ read: anyUnread })}
        >
          {t(anyUnread ? "markRead" : "markUnread")}
        </button>
      ) : null}
      <LabelsMenu
        inboxId={inbox.id}
        labels={labels}
        // No ✓: the picked threads' labels differ, so a pick only ever adds one.
        value={[]}
        onChange={([labelId]) => labelId && void runBulk({ labelId })}
        onCreated={(label) => void runBulk({ labelId: label.id })}
      />
    </div>
  ) : null;

  return (
    <>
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
                aria-pressed={!searching && folder === key}
                className={!searching && folder === key ? "active" : undefined}
                onClick={() => {
                  setSearch("");
                  setFolder(key);
                }}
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
        {searching ? (
          <p style={quietLine}>{t("searchAll")}</p>
        ) : folder === "trash" ? (
          <p style={quietLine}>{t("trashRetention", { days: TRASH_RETENTION_DAYS })}</p>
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
                <StateCard headline={searching ? tc("select.noResults") : t("emptyFolder")} />
              )
            ) : (
              <>
                <ul className={picking ? "ms-thread-list picking" : "ms-thread-list"}>
                  {rows.map((row) => (
                    <ThreadListRow
                      key={row.id}
                      row={row}
                      agent={inbox.kind === "agent"}
                      sent={row.folder === "sent"}
                      selected={row.id === threadId}
                      showFolder={searching}
                      picked={canPick && picked.has(row.id)}
                      onPick={canPick ? (range) => pick(row.id, range) : undefined}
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
              onClose={() => {
                // A lone search result leaves no row, and no folder is pressed, to take the pane's focus.
                const pane = splitRef.current?.querySelector("section");
                if (pane?.contains(document.activeElement)) focusHeader();
                toggleThread(threadId, "");
              }}
            />
          ) : null}
        </div>
      </div>
      {/* Outside the container above, which can hold a fixed box to itself instead of the window. */}
      {bulkBar}
    </>
  );
}

/** One line per thread; only what asks for action gets a pill. */
export function ThreadListRow({
  row,
  agent,
  sent,
  selected,
  showFolder = false,
  picked = false,
  onPick,
  onOpen,
}: {
  row: ThreadRow;
  agent: boolean;
  /** The Sent folder names the recipient: there every sender is this inbox. */
  sent: boolean;
  selected: boolean;
  /** Names the thread's folder, for a list that mixes them. */
  showFolder?: boolean;
  picked?: boolean;
  /** Ticks the row's checkbox, with Shift held as a range; without it the row has none. */
  onPick?: ((range: boolean) => void) | undefined;
  onOpen: () => void;
}) {
  const t = useTranslations("inboxes");
  const id = useId();
  // An agent's unread is its queue, not the person's: its dot says so.
  const readLabel = t(row.read ? "read" : agent ? "unreadAgent" : "unread");
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the row only widens its button's click; keyboard users reach the button
    <li
      className={`ms-thread-row${row.read ? "" : " unread"}${picked ? " picked" : ""}`}
      data-thread={row.id}
      onClick={onOpen}
    >
      {onPick ? (
        <input
          type="checkbox"
          className="ms-checkbox"
          aria-label={t("bulk.select", { name: senderName(row.from) || t("noSender") })}
          aria-describedby={`${id}-title`}
          checked={picked}
          onClick={(event) => event.stopPropagation()}
          // React hears a checkbox's change as its click, which carries the Shift key.
          onChange={(event) => onPick((event.nativeEvent as MouseEvent).shiftKey)}
        />
      ) : null}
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
          {showFolder ? (
            <span className="ms-badge ms-badge-neutral">{t(`folder.${row.folder}`)}</span>
          ) : null}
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
          aria-describedby={`${id}-dot ${id}-pills${row.has_attachment ? ` ${id}-files` : ""}`}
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
        {row.has_attachment ? (
          <span id={`${id}-files`} role="img" aria-label={t("attachmentsRow")}>
            <PaperclipIcon size={12} strokeWidth={2} />
          </span>
        ) : null}
        <RelativeTime date={row.received_at} />
      </span>
    </li>
  );
}
