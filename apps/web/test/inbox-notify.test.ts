// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOX_NOTIFY_KEY, setInboxNotify } from "@/lib/inbox-notify";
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
    // Without the permission a browser fires an error event and shows nothing.
    if (permission === "granted") shown.push(this);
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

describe("new mail", () => {
  function Shell() {
    return createElement("i", null, useInboxUnread(true));
  }
  let minute: number;
  beforeEach(() => {
    minute = 0;
  });
  const deliveredAt = (minutes: number) => new Date(minutes * 60_000);
  /** The next poll's answer, a minute after the one before: three unread threads, the last mail as told. */
  async function poll(newest: Date | null, teamId: string | null = "acme") {
    minute += 1;
    rq.data[UNREAD] = { count: 3, newest, at: deliveredAt(minute), teamId };
    await act(async () => root.render(createElement(Shell)));
  }
  /** One that finds mail delivered since. */
  const mail = (teamId?: string | null) => poll(deliveredAt(minute + 0.5), teamId);

  it("shows one notification while the page is hidden, never for the first answer", async () => {
    setInboxNotify(true);
    hide(true);
    await mail();
    expect(container.textContent).toBe("3");
    expect(shown).toHaveLength(0);
    // In a thread that was unread already: the count stays.
    await mail();
    expect(shown.map((n) => [n.title, n.options.body, n.options.tag])).toEqual([
      ["New mail", "Open Inboxes to read it.", INBOX_NOTIFY_KEY],
    ]);
    // The one before goes, so this one alerts.
    await mail();
    expect(shown.map((n) => n.closed)).toEqual([true, false]);
  });

  it("does not tell of old mail marked unread", async () => {
    setInboxNotify(true);
    hide(true);
    await poll(null);
    await poll(deliveredAt(0.5));
    expect(shown).toHaveLength(0);
  });

  it("does not tell of another team's mail, or of a support view's, opened in another tab", async () => {
    setInboxNotify(true);
    hide(true);
    await poll(null);
    await mail("other");
    await mail(null);
    await mail(null);
    const interval = rq.options[UNREAD]?.refetchInterval as (query: unknown) => unknown;
    expect(interval({ state: { data: rq.data[UNREAD] } })).toBe(false);
    expect(shown).toHaveLength(0);
    await poll(null, "other");
    await mail("other");
    expect(interval({ state: { data: rq.data[UNREAD] } })).toBe(60_000);
    expect(shown).toHaveLength(1);
  });

  it("tells of a mail once across tabs, and not of one that arrived in view", async () => {
    setInboxNotify(true);
    hide(true);
    await poll(null);
    const seen = deliveredAt(minute + 0.5);
    await poll(seen);
    expect(shown).toHaveLength(1);
    const reload = async () => {
      await act(async () => root.render(null));
      minute = 0;
      await poll(null);
    };
    await reload();
    await poll(seen);
    expect(shown).toHaveLength(1);
    hide(false);
    const later = deliveredAt(minute + 0.5);
    await poll(later);
    hide(true);
    await act(async () => root.render(null));
    minute = 1;
    await poll(null);
    await poll(later);
    expect(shown).toHaveLength(1);
  });

  it("stays quiet in view, while off, and under a support view", async () => {
    await poll(null);
    hide(true);
    await mail();
    expect(rq.options[UNREAD]?.refetchIntervalInBackground).toBe(false);
    await act(async () => setInboxNotify(true));
    expect(rq.options[UNREAD]?.refetchIntervalInBackground).toBe(true);
    // Turned on, it does not tell of what had already come.
    expect(shown).toHaveLength(0);
    hide(false);
    await mail();
    hide(true);
    setReadOnly(true);
    await mail();
    setReadOnly(false);
    // A permission taken back in the browser's settings turns it off too.
    permission = "denied";
    await mail();
    expect(shown).toHaveLength(0);
  });

  it("opens Inboxes in the tab that showed it", async () => {
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    setInboxNotify(true);
    hide(true);
    await poll(null);
    await mail();
    await act(async () => shown[0]?.onclick?.());
    expect(focus).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledWith("/inboxes");
    expect(shown[0]?.closed).toBe(true);
  });

  it("survives a phone whose Notification can't be constructed", async () => {
    setInboxNotify(true);
    hide(true);
    throws = true;
    await poll(null);
    await mail();
    expect(container.textContent).toBe("3");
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
    expect(shown).toHaveLength(0);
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

  it("is not offered where a page can ask but not show one, as on Android Chrome", async () => {
    permission = "default";
    throws = true;
    await menu();
    expect(items()).toEqual([en.inboxes.edit.title]);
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
