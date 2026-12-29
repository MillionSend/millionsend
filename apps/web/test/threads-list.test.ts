// @vitest-environment jsdom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxDetail, ThreadRow } from "@/app/(dashboard)/inboxes/parts";

const en = {
  inboxes: (await import("../messages/en/inboxes.json")).default,
  common: (await import("../messages/en/common.json")).default,
};

// The real English catalogs, so the test reads what a customer reads.
vi.mock("next-intl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-intl")>();
  return {
    ...actual,
    useLocale: () => "en",
    useTranslations: (namespace: keyof typeof en) =>
      actual.createTranslator({ locale: "en", messages: en, namespace }),
  };
});
// The page's query string, what each query answers by procedure path, and the
// input the thread list and search were last asked with.
const page = vi.hoisted(() => ({
  search: "",
  answers: {} as Record<string, unknown>,
  asked: {} as Record<string, { folders?: string[]; query?: string }>,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(page.search),
}));
// Every thread update sent, the threads that refuse one, and how many ran at once.
const updates = vi.hoisted(() => ({
  sent: [] as Record<string, unknown>[],
  refused: new Set<string>(),
  running: 0,
  most: 0,
}));
const invalidate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { path: string }) => ({ data: page.answers[options.path] }),
  useInfiniteQuery: (options: { path: string; folders?: string[] }) => {
    page.asked[options.path] = options;
    return { data: page.answers[options.path], isPending: false };
  },
  useMutation: () => ({
    mutate: vi.fn(),
    mutateAsync: async ({ inboxId: _, ...change }: Record<string, unknown>) => {
      updates.sent.push(change);
      updates.most = Math.max(updates.most, ++updates.running);
      await Promise.resolve();
      updates.running -= 1;
      if (updates.refused.has(String(change.threadId))) throw new Error("refused");
    },
    isPending: false,
    error: null,
  }),
  useQueryClient: () => ({ invalidateQueries: invalidate }),
}));
// Each procedure helper answers with its path and the input it was given.
vi.mock("@/lib/trpc", () => {
  const at = (path: string): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => at(path ? `${path}.${String(key)}` : String(key)),
      apply: (_, __, [options]) => ({ ...options, path }),
    });
  const root = at("");
  return { useTRPC: () => root };
});

const { ThreadsTab } = await import("@/app/(dashboard)/inboxes/[id]/threads-tab");
const { ToastHost } = await import("@/components/toast");
const { setReadOnly } = await import("@/lib/read-only");

const LIST = "inboxes.threads.list.infiniteQueryOptions";
const SEARCH = "inboxes.threads.search.infiniteQueryOptions";
const thread = (id: string, name: string, more: Partial<ThreadRow> = {}) =>
  ({
    id,
    subject: `Subject ${id}`,
    from: `${name} <${name.toLowerCase()}@example.com>`,
    to: ["support@acme.example"],
    labels: [],
    message_count: 1,
    has_attachment: false,
    read: true,
    received_at: new Date().toISOString(),
    folder: "inbox",
    quarantined: 0,
    snippet: "",
    ...more,
  }) as unknown as ThreadRow;
const four = [
  thread("t1", "Ana"),
  thread("t2", "Bruno"),
  thread("t3", "Carla"),
  thread("t4", "Davi"),
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom lays nothing out, so it has no scrolling to do.
  Element.prototype.scrollIntoView = () => {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Object.assign(updates, { sent: [], refused: new Set(), running: 0, most: 0 });
  Object.assign(page, { search: "", answers: {}, asked: {} });
  invalidate.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setReadOnly(false);
  vi.unstubAllGlobals();
});

const $ = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T & Element>(selector);
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
async function click(target: Element | null | undefined, init: MouseEventInit = {}) {
  expect(target).toBeTruthy();
  await act(async () => {
    (target as HTMLElement).focus();
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  });
}
async function search(text: string) {
  const field = $<HTMLInputElement>('input[placeholder="Search threads…"]');
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(field, text);
    field?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const box = (id: string) => $<HTMLInputElement>(`[data-thread="${id}"] > .ms-checkbox`);
const picked = () => $$(".ms-thread-row.picked").map((row) => row.dataset.thread);
const bar = () => $(".ms-bulk-bar");
const inBar = (label: string) =>
  $$(".ms-bulk-bar button").find((button) => button.textContent === label);
const folder = (label: string) => $$(".ms-tabs button").find((b) => b.textContent === label);
async function moveTo(label: string) {
  await click($('.ms-bulk-bar button[aria-label="Move"]'));
  await click($$('[role="menuitem"]').find((item) => item.textContent === label));
}

async function show(
  rows: ThreadRow[],
  { url = "", inbox = {} }: { url?: string; inbox?: Partial<InboxDetail> } = {},
) {
  page.search = url;
  page.answers = {
    [LIST]: { pages: [{ items: rows }] },
    [SEARCH]: { pages: [{ items: rows }] },
    "inboxes.threads.get.queryOptions": rows[0],
    "inboxes.threads.emails.infiniteQueryOptions": { pages: [{ items: [] }] },
    "inboxes.drafts.list.queryOptions": { items: [] },
    "inboxes.labels.list.queryOptions": [{ id: "l1", name: "Billing", color: "#46A758" }],
  };
  await act(async () =>
    root.render(
      createElement(
        Fragment,
        null,
        createElement(ThreadsTab, {
          inbox: { id: "i1", kind: "human", expired: false, ...inbox } as InboxDetail,
        }),
        createElement(ToastHost),
      ),
    ),
  );
}

describe("picking threads", () => {
  it("ticks one, a Shift range either way, then every row shown, without opening any", async () => {
    await show(four);
    expect(bar()).toBeNull();
    expect(box("t2")?.getAttribute("aria-label")).toBe("Select the thread from Bruno");
    await click(box("t2"));
    expect(picked()).toEqual(["t2"]);
    await click(box("t4"), { shiftKey: true });
    expect(picked()).toEqual(["t2", "t3", "t4"]);
    expect($(".ms-bulk-count")?.textContent).toBe("3 selected");
    // From t4 back up: the range follows what the click makes of its own row.
    await click(box("t3"), { shiftKey: true });
    expect(picked()).toEqual(["t2"]);

    const all = $<HTMLInputElement>('.ms-bulk-bar input[aria-label="Select every thread shown"]');
    expect(all?.indeterminate).toBe(true);
    await click(all);
    expect(picked()).toEqual(["t1", "t2", "t3", "t4"]);
    expect(all?.checked).toBe(true);
    expect($("section")).toBeNull();

    // The bar goes with its last thread, and hands its focus to the row picked last.
    await click($('.ms-bulk-bar button[aria-label="Clear selection"]'));
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(box("t3"));
  });

  it("starts over in another folder, under a search or a filter, and drops what left the list", async () => {
    await show(four);
    const pickTwo = async () => {
      await click(box("t1"));
      await click(box("t2"));
      expect(picked()).toEqual(["t1", "t2"]);
    };
    await pickTwo();
    await click(folder("Archive"));
    expect(bar()).toBeNull();
    await click(folder("Inbox"));
    expect(bar()).toBeNull();
    await pickTwo();
    await search("invoice");
    expect(bar()).toBeNull();
    await pickTwo();
    await click($('[role="combobox"][aria-label="Filter"]'));
    await click($$('[role="option"]').find((option) => option.textContent === "Unread"));
    expect(bar()).toBeNull();

    await pickTwo();
    await show(four.slice(1));
    expect($(".ms-bulk-count")?.textContent).toBe("1 selected");
  });

  it("is not offered in an expired inbox or a read-only support view", async () => {
    await show(four, { inbox: { expired: true } });
    expect($(".ms-thread-row .ms-checkbox")).toBeNull();
    setReadOnly(true);
    await show(four);
    expect($(".ms-thread-row .ms-checkbox")).toBeNull();
    setReadOnly(false);
    await show(four);
    expect($$(".ms-thread-row .ms-checkbox")).toHaveLength(4);
  });
});

describe("a bulk change", () => {
  it("moves one thread at a time, keeps the refused picked, closes a moved thread's pane, and undoes", async () => {
    updates.refused.add("t2");
    await show(four, { url: "thread=t1" });
    expect($("section")).not.toBeNull();
    await click(box("t1"));
    await click(box("t3"), { shiftKey: true });
    await click($('.ms-bulk-bar button[aria-label="Move"]'));
    // Not to where they are.
    expect($$('[role="menuitem"]').map((item) => item.textContent)).toEqual([
      "Archive",
      "Spam",
      "Trash",
    ]);
    await click($$('[role="menuitem"]')[0]);
    expect(updates.sent).toEqual(
      ["t1", "t2", "t3"].map((threadId) => ({ threadId, folder: "archive" })),
    );
    expect(updates.most).toBe(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect($(".ms-toast")?.textContent).toContain(
      "2 threads moved to Archive. 1 thread couldn't be updated.",
    );
    expect($("section")).toBeNull();
    // The one refused is still picked, and the bar keeps the focus.
    expect(picked()).toEqual(["t2"]);
    expect(bar()?.contains(document.activeElement)).toBe(true);

    updates.sent = [];
    await click($$(".ms-toast button").find((button) => button.textContent === "Undo"));
    // Only what moved goes back.
    expect(updates.sent).toEqual(["t1", "t3"].map((threadId) => ({ threadId, folder: "inbox" })));
    expect($(".ms-toast")?.textContent).toContain("2 threads moved to Inbox.");
    expect($(".ms-toast button")).toBeNull();

    updates.refused.clear();
    await click(box("t3"));
    await moveTo("Archive");
    expect(bar()).toBeNull();
    // The rows on their way out don't take the focus.
    expect(document.activeElement).toBe(box("t4"));
  });

  it("offers no Undo for a thread moved out of Sent, where nothing moves back", async () => {
    await show([thread("t1", "Ana", { folder: "sent" })], { url: "folder=sent" });
    await click(box("t1"));
    // Nor is there received mail to mark unread.
    expect(inBar("Mark as unread")).toBeUndefined();
    await moveTo("Trash");
    expect($(".ms-toast")?.textContent).toContain("1 thread moved to Trash.");
    expect($(".ms-toast button")).toBeNull();
  });

  it("marks read while any is unread, else unread, and adds a label", async () => {
    await show([thread("t1", "Ana", { read: false }), thread("t2", "Bruno")]);
    await click(box("t1"));
    await click(box("t2"));
    await click(inBar("Mark as read"));
    expect(updates.sent).toEqual([
      { threadId: "t1", read: true },
      { threadId: "t2", read: true },
    ]);
    expect($(".ms-toast")?.textContent).toContain("2 threads updated.");

    updates.sent = [];
    await click(box("t2"));
    await click(inBar("Mark as unread"));
    await click(box("t2"));
    await click($('.ms-bulk-bar [role="combobox"]'));
    await click($$('[role="option"]').find((option) => option.textContent === "Billing"));
    expect(updates.sent).toEqual([
      { threadId: "t2", read: false },
      { threadId: "t2", labelId: "l1" },
    ]);
    // The picker held the focus as it went with the bar.
    expect(document.activeElement).toBe(box("t2"));
  });

  it("closes the Move menu when the focus goes elsewhere, as to the command palette", async () => {
    await show(four);
    await click(box("t1"));
    await click($('.ms-bulk-bar button[aria-label="Move"]'));
    expect($('[role="menu"]')).not.toBeNull();
    await act(async () => $('input[placeholder="Search threads…"]')?.focus());
    expect($('[role="menu"]')).toBeNull();
  });

  it("puts threads in Trash or Spam back in the inbox", async () => {
    await show([thread("t1", "Ana", { folder: "trash" })], { url: "folder=trash" });
    await click(box("t1"));
    await click(inBar("Restore"));
    expect(updates.sent).toEqual([{ threadId: "t1", folder: "inbox" }]);
    await show([thread("t2", "Bruno", { folder: "spam" })], { url: "folder=spam" });
    await click(box("t2"));
    expect(inBar("Restore")).toBeUndefined();
    await click(inBar("Not spam"));
    expect(updates.sent).toHaveLength(2);
  });
});

describe("searching threads", () => {
  const found = [
    thread("t1", "Ana"),
    thread("t2", "Bruno", { folder: "trash" }),
    thread("t3", "Support", { folder: "sent", to: ["Carla <carla@example.com>"] }),
  ];
  const badges = () => $$(".ms-thread-row .ms-badge").map((badge) => badge.textContent);

  it("looks in every folder, naming each row's, until a folder is opened", async () => {
    await show(found, { url: "folder=trash" });
    expect(page.asked[LIST]?.folders).toEqual(["trash"]);
    expect($(".ms-threads")?.textContent).toContain("Threads in Trash are deleted");
    expect(badges()).toEqual([]);

    await search("invoice");
    expect(page.asked[SEARCH]).toMatchObject({
      query: "invoice",
      folders: ["inbox", "archive", "spam", "sent", "trash"],
    });
    expect($('.ms-tabs [aria-pressed="true"]')).toBeNull();
    expect($(".ms-threads")?.textContent).toContain("Searching every folder.");
    expect($(".ms-threads")?.textContent).not.toContain("Threads in Trash are deleted");
    expect(badges()).toEqual(["Inbox", "Trash", "Sent"]);
    expect($('[data-thread="t3"] .ms-thread-name')?.textContent).toBe("To Carla");
    await click($('[data-thread="t2"]'));
    expect($("section")).not.toBeNull();

    await click(folder("Archive"));
    expect($<HTMLInputElement>('input[placeholder="Search threads…"]')?.value).toBe("");
    expect(page.asked[LIST]?.folders).toEqual(["archive"]);
    expect($('.ms-tabs [aria-pressed="true"]')?.textContent).toBe("Archive");
    expect(badges()).toEqual([]);
  });

  it("moves results of mixed folders, and Undo sends each back to its own", async () => {
    await show(found);
    await search("invoice");
    await click(box("t1"));
    await click(box("t2"));
    // They share no folder, so every one is offered and a thread already there stays put.
    expect(inBar("Restore")).toBeUndefined();
    await moveTo("Archive");
    updates.sent = [];
    await click($(".ms-toast button"));
    expect(updates.sent).toEqual([
      { threadId: "t1", folder: "inbox" },
      { threadId: "t2", folder: "trash" },
    ]);
    expect($(".ms-toast")?.textContent).toContain("2 threads updated.");
  });

  it("says when no folder has a match", async () => {
    await show([]);
    expect($(".ms-threads")?.textContent).toContain("Nothing in this folder.");
    await search("invoice");
    expect($(".ms-threads")?.textContent).toContain("No results.");
  });
});

it("marks a thread that has files with a named paperclip its button reads out", async () => {
  await show([thread("t1", "Ana", { has_attachment: true }), thread("t2", "Bruno")]);
  const clip = $('.ms-thread-time [role="img"]');
  expect($$('.ms-thread-time [role="img"]')).toHaveLength(1);
  expect(clip?.getAttribute("aria-label")).toBe("Has attachments");
  const read = $('[data-thread="t1"] .ms-thread-open')?.getAttribute("aria-describedby");
  expect(read?.split(" ")).toContain(clip?.id);
});
