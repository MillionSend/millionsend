// @vitest-environment jsdom

import { QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setInboxNotify } from "@/lib/inbox-notify";

const poll = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
vi.mock("@/lib/trpc", () => ({
  useTRPC: () => ({
    inboxes: {
      unread: {
        queryOptions: (_: undefined, options: object) => ({
          queryKey: ["unread"],
          queryFn: poll,
          ...options,
        }),
      },
    },
  }),
}));

const { makeQueryClient } = await import("@/components/providers");
const { INBOX_POLL_MS, useInboxUnread } = await import("@/lib/use-inbox-unread");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// With the app's own query client, whose default retries wait for the page to be in view.
it("keeps a hidden tab polling, and telling of new mail, after a poll fails", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const notified = vi.fn();
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor(title: string) {
        notified(title);
      }
    },
  );
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  setInboxNotify(true);
  const at = new Date();
  poll
    .mockResolvedValueOnce({ count: 0, newest: null, at, teamId: "acme" })
    .mockRejectedValueOnce(new Error("502"))
    .mockResolvedValue({ count: 1, newest: new Date(at.getTime() + 1), at, teamId: "acme" });

  const root = createRoot(document.createElement("div"));
  const Shell = () => createElement("i", null, useInboxUnread(true));
  await act(async () =>
    root.render(
      createElement(QueryClientProvider, { client: makeQueryClient() }, createElement(Shell)),
    ),
  );
  await act(async () => vi.advanceTimersByTimeAsync(3 * INBOX_POLL_MS));
  expect(poll).toHaveBeenCalledTimes(4);
  expect(notified).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});
