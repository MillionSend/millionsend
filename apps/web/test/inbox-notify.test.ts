// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOX_NOTIFY_KEY, newlyUnread, setInboxNotify } from "@/lib/inbox-notify";
import { setReadOnly } from "@/lib/read-only";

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
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/inboxes/i1",
  useParams: () => ({ id: "i1" }),
  useSearchParams: () => new URLSearchParams(),
}));
// What each query answers, by procedure path, and the options it was asked with.
const rq = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  options: {} as Record<string, Record<string, unknown>>,
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { path: string }) => {
    rq.options[options.path] = options;
    return { data: rq.data[options.path] };
  },
  useMutation: () => ({ mutate: () => {}, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: () => {}, removeQueries: () => {} }),
}));
// Each procedure helper answers with its path and the options it was given.
vi.mock("@/lib/trpc", () => {
  const at = (path: string): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => at(path ? `${path}.${String(key)}` : String(key)),
      apply: (_, __, args) => ({ ...args[0], ...args[1], path }),
    });
  const root = at("");
  return { useTRPC: () => root };
});
// The page around the menu: its tabs and dialogs ask for what no test here answers.
vi.mock("@/app/(dashboard)/inboxes/[id]/threads-tab", () => ({ ThreadsTab: () => null }));
vi.mock("@/app/(dashboard)/inboxes/[id]/send-dialog", () => ({ SendDialog: () => null }));

const { useInboxUnread } = await import("@/lib/use-inbox-unread");
const { InboxView } = await import("@/app/(dashboard)/inboxes/[id]/inbox-view");
const { ToastHost } = await import("@/components/toast");

const UNREAD = "inboxes.unread.queryOptions";
/** What the browser was asked to show, in order. */
let shown: { title: string; options: NotificationOptions; closed: boolean; onclick?: () => void }[];
let permission: NotificationPermission;
/** What the browser's own question is answered with. */
let answer: NotificationPermission;
let throws: boolean;
let container: HTMLDivElement;
let root: Root;

class FakeNotification {
  static get permission() {
    return permission;
  }
  static requestPermission = async () => {
    permission = answer;
    return answer;
  };
  closed = false;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    if (throws) throw new TypeError("Illegal constructor");
    shown.push(this);
  }
  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", FakeNotification);
  localStorage.clear();
  push.mockReset();
  rq.data = {};
  shown = [];
  permission = "granted";
  answer = "granted";
  throws = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setReadOnly(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const hide = (hidden: boolean) => vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);

describe("newlyUnread", () => {
  const more = (previous: number | undefined, next: number | undefined, p = {}) =>
    newlyUnread({ enabled: true, hidden: true, previous, next, ...p });

  it("is the rise since the previous count", () => {
    expect(more(0, 1)).toBe(1);
    expect(more(2, 5)).toBe(3);
    expect(more(5, 5)).toBe(0);
    expect(more(5, 2)).toBe(0);
  });

  it("is none for the first count, on a page in view, or while off", () => {
    expect(more(undefined, 4)).toBe(0);
    expect(more(4, undefined)).toBe(0);
    expect(more(2, 5, { hidden: false })).toBe(0);
    expect(more(2, 5, { enabled: false })).toBe(0);
  });
});

describe("a rise in unread mail", () => {
  function Shell() {
    return createElement("i", null, useInboxUnread(true));
  }
  /** The next poll's answer. */
  async function count(unread: number | undefined) {
    rq.data[UNREAD] = unread;
    await act(async () => root.render(createElement(Shell)));
  }

  it("shows one notification while the page is hidden, never for the first count", async () => {
    setInboxNotify(true);
    hide(true);
    await count(undefined);
    await count(3);
    expect(shown).toHaveLength(0);
    await count(4);
    expect(shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
      ["New mail", "Open Inboxes to read it.", INBOX_NOTIFY_KEY],
    ]);
    // Read elsewhere, then three more: the one before goes, so this one alerts.
    await count(1);
    await count(4);
    expect(shown.map((n) => [n.title, n.closed])).toEqual([
      ["New mail", true],
      ["New mail in 3 threads", false],
    ]);
  });

  it("stays quiet in view, while off, and under a support view", async () => {
    await count(1);
    hide(true);
    await count(2);
    expect(rq.options[UNREAD]?.refetchIntervalInBackground).toBe(false);
    await act(async () => setInboxNotify(true));
    expect(rq.options[UNREAD]?.refetchIntervalInBackground).toBe(true);
    // Turned on, it does not tell of what had already come.
    expect(shown).toHaveLength(0);
    hide(false);
    await count(3);
    hide(true);
    setReadOnly(true);
    await count(4);
    setReadOnly(false);
    // A permission taken back in the browser's settings turns it off too.
    permission = "denied";
    await count(5);
    expect(shown).toHaveLength(0);
  });

  it("opens Inboxes in the tab that showed it", async () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    setInboxNotify(true);
    hide(true);
    await count(0);
    await count(1);
    await act(async () => shown[0]?.onclick?.());
    expect(focus).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith("/inboxes");
    expect(shown[0]?.closed).toBe(true);
  });

  it("survives a phone whose Notification can't be constructed", async () => {
    setInboxNotify(true);
    hide(true);
    throws = true;
    await count(0);
    await count(2);
    expect(container.textContent).toBe("2");
  });
});

describe("the inbox page's menu", () => {
  const { on, off, enabled, disabled, blocked } = en.inboxes.notify;
  const items = () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent);
  /** The page of an inbox of this kind, its menu open. */
  async function menu(kind: "human" | "agent" = "human") {
    rq.data["inboxes.get.queryOptions"] = {
      id: "i1",
      kind,
      name: "Support",
      email_address: "support@acme.example",
      channels: { webhook: false, key: false },
      received_30d: 0,
      pending_approval: 0,
      quarantined: 0,
      expires_at: null,
      expired: false,
      shared: false,
    };
    await act(async () =>
      root.render(
        createElement("div", null, createElement(InboxView), createElement(ToastHost, null)),
      ),
    );
    await open();
  }
  const open = () =>
    act(async () => document.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.click());
  const choose = (label: string) =>
    act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((el) => el.textContent === label)
        ?.click(),
    );
  const said = () => document.querySelector(".ms-toast")?.textContent ?? "";

  it("asks the browser, then turns on, and off again", async () => {
    permission = "default";
    await menu();
    expect(items()).toEqual([en.inboxes.edit.title, on]);
    await choose(on);
    expect(said()).toContain(enabled);
    expect(localStorage.getItem(INBOX_NOTIFY_KEY)).toBe("1");
    await open();
    expect(items()).toContain(off);
    await choose(off);
    expect(said()).toContain(disabled);
    expect(localStorage.getItem(INBOX_NOTIFY_KEY)).toBeNull();
  });

  it("says when the browser blocks it, and nothing when its question is closed", async () => {
    permission = "default";
    answer = "default";
    await menu();
    await choose(on);
    expect(said()).toBe("");
    answer = "denied";
    await open();
    await choose(on);
    expect(said()).toContain(blocked);
    expect(localStorage.getItem(INBOX_NOTIFY_KEY)).toBeNull();
  });

  it("is not offered on an agent inbox, under a support view, or without the API", async () => {
    await menu("agent");
    expect(items()).toEqual([en.inboxes.edit.title]);
    await act(async () => root.render(null));
    setReadOnly(true);
    await menu();
    expect(items()).toEqual([en.inboxes.edit.title]);
    await act(async () => root.render(null));
    setReadOnly(false);
    vi.stubGlobal("Notification", undefined);
    await menu();
    expect(items()).toEqual([en.inboxes.edit.title]);
  });
});
