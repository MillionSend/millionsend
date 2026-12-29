"use client";

import { useSyncExternalStore } from "react";

/** localStorage key, and the notifications' tag: "1" while this browser tells of new mail. */
export const INBOX_NOTIFY_KEY = "ms-inbox-notify";
/** localStorage key: when the last mail any tab saw arrive was delivered. */
const NOTIFIED_KEY = "ms-inbox-notified";
// Tells the app shell in this tab; "storage" covers the other tabs.
const NOTIFY_EVENT = "ms-inbox-notify";

/**
 * Whether the browser has notifications to ask for and lets a page show them:
 * Android Chrome grants the permission, then throws on the constructor. Trying
 * it shows nothing until the permission is granted, so it is not tried after.
 */
export function canNotify(): boolean {
  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  try {
    new Notification("");
    return true;
  } catch {
    return false;
  }
}

/** The browser's permission counts too: it can be taken back in its settings at any time. */
function notifying(): boolean {
  try {
    return (
      typeof Notification !== "undefined" &&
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

/** What one poll of the unread count answers. */
interface UnreadMail {
  newest: Date | null;
  at: Date;
  teamId: string | null;
}

/**
 * Whether mail came between two polls. Both must be the same team's: another
 * tab can switch it, or open a support view (null), for every tab.
 */
export function newMail(previous: UnreadMail, next: UnreadMail): boolean {
  return (
    next.teamId !== null &&
    next.teamId === previous.teamId &&
    next.newest !== null &&
    next.newest > previous.at
  );
}

/** Marks mail delivered at `newest` as seen to arrive, for every tab; false where one already did. */
export function claimNotice(newest: Date): boolean {
  try {
    const at = newest.toISOString();
    if ((localStorage.getItem(NOTIFIED_KEY) ?? "") >= at) return false;
    localStorage.setItem(NOTIFIED_KEY, at);
  } catch {
    // Storage unavailable: each tab tells of it.
  }
  return true;
}
