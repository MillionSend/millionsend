"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { claimNotice, INBOX_NOTIFY_KEY, newMail, useInboxNotify } from "@/lib/inbox-notify";
import { isReadOnly } from "@/lib/read-only";
import { useTRPC } from "@/lib/trpc";
import { confirmUnsavedNavigation } from "@/lib/use-unsaved-warning";

/**
 * How often inbox data refreshes on its own while the page is open: an open
 * folder's list and the sidebar's unread count.
 */
export const INBOX_POLL_MS = 60_000;

/**
 * Unread threads across the team's People inboxes, for the sidebar's count
 * and the phone menu's dot: 0 until it loads, and where the instance takes no
 * mail. Never polled under a support view, which counts every read on its grant.
 * Where the browser was asked to tell of new mail, a hidden tab keeps polling
 * and new mail shows a notification, so mount this once per page.
 */
export function useInboxUnread(receiving: boolean): number {
  const t = useTranslations("inboxes");
  const router = useRouter();
  const trpc = useTRPC();
  const notify = useInboxNotify();
  const { data } = useQuery(
    trpc.inboxes.unread.queryOptions(undefined, {
      enabled: receiving,
      // A null team is a support view that another tab opened.
      refetchInterval: ({ state }) =>
        isReadOnly() || state.data?.teamId === null ? false : INBOX_POLL_MS,
      refetchIntervalInBackground: notify,
      // The next poll is the retry. A retry of react-query's waits for the page
      // to be in view, and a hidden tab's later polls all wait with it.
      retry: false,
    }),
  );
  const previous = useRef<typeof data>(undefined);
  const shown = useRef<Notification | undefined>(undefined);
  useEffect(() => {
    const last = previous.current;
    previous.current = data;
    if (!data?.newest || !last || !newMail(last, data)) return;
    // Claimed in a page in view too, so that no hidden tab tells of it later.
    if (!claimNotice(data.newest) || !notify || isReadOnly() || !document.hidden) return;
    // One still in the system's list would be replaced without alerting anyone.
    shown.current?.close();
    try {
      const notification = new Notification(t("notify.title"), {
        body: t("notify.body"),
        tag: INBOX_NOTIFY_KEY,
      });
      notification.onclick = () => {
        notification.close();
        window.focus();
        if (confirmUnsavedNavigation()) router.push("/inboxes");
      };
      shown.current = notification;
    } catch {
      // Some phones have the API but throw here: only a service worker may notify there.
    }
  }, [data, notify, t, router]);
  return receiving ? (data?.count ?? 0) : 0;
}

/**
 * Refetches the count at once. The sidebar stays mounted across pages, so a
 * change made elsewhere (a read, a release, a deleted inbox or domain) shows
 * there only when told, or on the next poll.
 */
export function useRefreshInboxUnread(): () => void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: trpc.inboxes.unread.queryKey() });
  };
}
