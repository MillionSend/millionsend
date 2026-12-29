"use client";

import { useSyncExternalStore } from "react";

/** localStorage key, and the notifications' tag: "1" while this browser tells of new mail. */
export const INBOX_NOTIFY_KEY = "ms-inbox-notify";
// Tells the app shell in this tab; "storage" covers the other tabs.
const NOTIFY_EVENT = "ms-inbox-notify";

/** Whether the browser has notifications to ask for. */
export function canNotify(): boolean {
  return typeof Notification !== "undefined";
}

/** The browser's permission counts too: it can be taken back in its settings at any time. */
function notifying(): boolean {
  try {
    return (
      canNotify() &&
      Notification.permission === "granted" &&
      localStorage.getItem(INBOX_NOTIFY_KEY) === "1"
    );
  } catch {
    return false;
  }
}

function onNotifyChange(callback: () => void): () => void {
  window.addEventListener(NOTIFY_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(NOTIFY_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

/** Whether this browser shows a notification when new mail arrives. */
export function useInboxNotify(): boolean {
  return useSyncExternalStore(onNotifyChange, notifying, () => false);
}

export function setInboxNotify(on: boolean): void {
  try {
    if (on) localStorage.setItem(INBOX_NOTIFY_KEY, "1");
    else localStorage.removeItem(INBOX_NOTIFY_KEY);
  } catch {
    // Storage unavailable: it stays off.
  }
  window.dispatchEvent(new Event(NOTIFY_EVENT));
}

/**
 * How many more unread threads to notify of: the rise since the previous
 * count, while the page is hidden. The first count after a load has nothing
 * to compare with, so it notifies of none.
 */
export function newlyUnread(p: {
  enabled: boolean;
  hidden: boolean;
  previous: number | undefined;
  next: number | undefined;
}): number {
  if (!p.enabled || !p.hidden || p.previous === undefined || p.next === undefined) return 0;
  return Math.max(0, p.next - p.previous);
}
