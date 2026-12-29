// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({
  search: "",
  window: undefined as unknown,
  // Whether the window answer still belongs to the range before.
  stale: false,
  received: undefined as unknown,
  // Every query the page asked for, those switched off left out.
  asked: [] as string[],
  // Queries that gave up without an answer.
  failed: [] as string[],
  // What the server rendered the page with.
  initial: { allTimeSent: 0, allTimeDelivered: 0, allTimeReceived: 0 },
  health: undefined as unknown,
  details: undefined as unknown,
}));

// The real English catalogs, so the test reads what the cards show.
vi.mock("next-intl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-intl")>();
  const messages = {
    metrics: (await import("../messages/en/metrics.json")).default,
    emails: (await import("../messages/en/emails.json")).default,
    common: (await import("../messages/en/common.json")).default,
    inboxes: (await import("../messages/en/inboxes.json")).default,
  };
  return {
    ...actual,
    useLocale: () => "en",
    useTranslations: (namespace: string) =>
      actual.createTranslator({ locale: "en", messages, namespace: namespace as "metrics" }),
  };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(data.search) }));
// The drawer portals to document.body, which a server render does not have.
vi.mock("@/components/drawer", () => ({
  Drawer: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? createElement("div", null, children) : null,
}));
// Every trpc helper answers with the procedure's path, so useQuery can tell them apart.
vi.mock("@/lib/trpc", () => {
  const at = (path: string[]): unknown =>
    new Proxy(() => ({ path: path.join(".") }), {
      get: (_target, key: string) => at([...path, key]),
      apply: (_target, _this, [, options]: [unknown, { enabled?: boolean }?]) => ({
        ...options,
        path: path.slice(0, -1).join("."),
      }),
    });
  return { useTRPC: () => at([]) };
});
vi.mock("@tanstack/react-query", () => ({
  keepPreviousData: undefined,
  useQuery: ({ path, enabled }: { path: string; enabled?: boolean }) => {
    if (enabled !== false) data.asked.push(path);
    const answer = {
      "metrics.window": data.window,
      "metrics.health": data.health,
      "metrics.received": data.received,
      "metrics.accountScoreDetails": data.details,
    }[path];
    return {
      data: answer,
      isPending: answer === undefined && !data.failed.includes(path),
      isPlaceholderData: path === "metrics.window" && data.stale,
    };
  },
}));

const { MetricsView } = await import("@/app/(dashboard)/metrics/metrics-view");
const { ScoreDetailsDrawer } = await import("@/app/(dashboard)/metrics/score-details");

const DAYS = ["2026-10-16", "2026-10-17", "2026-10-18"];
const COUNTS = { accepted: 0, delivered: 0, bounced: 0, hardBounced: 0, opened: 0 };
const ZERO = { ...COUNTS, sent: 0, complained: 0, clicked: 0, prefetched: 0, received: 0 };

type ComplaintDay = { day: string; complaintSent: number; complained: number };
const COMPLAINT_DAYS: ComplaintDay[] = [
  { day: DAYS[0] ?? "", complaintSent: 2_000, complained: 1 },
  { day: DAYS[1] ?? "", complaintSent: 4_000, complained: 1 },
  { day: DAYS[2] ?? "", complaintSent: 4_000, complained: 0 },
];
// Oct 13's mail all went to inboxes that never report spam, yet drew a complaint.
const LATE_DAYS: ComplaintDay[] = [
  { day: "2026-10-12", complaintSent: 2_000, complained: 1 },
  { day: "2026-10-13", complaintSent: 0, complained: 1 },
  { day: "2026-10-14", complaintSent: 5_000, complained: 1 },
  { day: "2026-10-15", complaintSent: 0, complained: 0 },
  { day: "2026-10-16", complaintSent: 3_000, complained: 0 },
];

function load(
  health: { complaintRate: number; complaintSent: number },
  complaintDays: ComplaintDay[] = COMPLAINT_DAYS,
): void {
  const sum = (key: "complaintSent" | "complained") =>
    complaintDays.reduce((acc, d) => acc + d[key], 0);
  data.window = {
    // The viewer's days, every one with 5,000 sends and a complaint.
    days: DAYS.map((day) => ({ ...ZERO, day, sent: 5_000, delivered: 5_000, complained: 1 })),
    totals: { ...ZERO, sent: 15_000, delivered: 15_000, complained: 3 },
    allTimeSent: 15_000,
    allTimeDelivered: 15_000,
    allTimeReceived: 0,
    liftedHardBounced: 0,
    today: DAYS[2],
    complaints: {
      days: complaintDays,
      sent: 25_000,
      complaintSent: sum("complaintSent"),
      complained: sum("complained"),
      today: complaintDays.at(-1)?.day,
    },
  };
  data.health = { status: "ok", reasons: [], bounceRate: 0, sent: 25_000, ...health };
}

function render(
  health: { complaintRate: number; complaintSent: number },
  complaintDays?: ComplaintDay[],
): string {
  load(health, complaintDays);
  return renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
}

/** The markup of the KPI card that carries `label`. */
function card(html: string, label: string): string {
  const found = html.split('class="ms-kpi-card"').find((part) => part.includes(`>${label}<`));
  if (!found) throw new Error(`no card labelled ${label}`);
  return found;
}

describe("the complaint card", () => {
  it("draws each UTC day over its sends that could draw a complaint, as its headline does", () => {
    const complaints = card(
      render({ complaintRate: 0.0004, complaintSent: 5_000 }),
      "Complaint rate",
    );
    expect(complaints).toContain(">last 7 UTC days, by send date<");
    expect(complaints).toContain(">0.04%<");
    // 1 in 2,000 sits on the 0.05% line, 1 in 4,000 halfway; over every send
    // (1 in 5,000) the first would stand at 42px.
    const heights = [...complaints.matchAll(/height:(\d+)px;background:var\(--ms-warn\)/g)].map(
      (m) => Number(m[1]),
    );
    expect(heights).toEqual([106, 53, 2]);
    // The window's rate: 2 complaints over 10,000 sends that could draw one.
    expect(complaints).toMatch(/>Complained<.*?>2<.*?>0\.02%</s);
    // What the rate leaves out says so, and how much of the mail it is.
    expect(complaints).toMatch(/report spam<.*?>not counted<.*?>15,000<.*?>60\.0%</s);
  });

  it("has no rate while nothing sent could draw a complaint, whatever went to Gmail", () => {
    const complaints = card(render({ complaintRate: 0, complaintSent: 0 }), "Complaint rate");
    expect(complaints).toMatch(/Complaint rate<\/div>.*?ms-digits[^>]*>—</s);
  });

  it("draws the newest days that sent mail lighter while complaints about it arrive", () => {
    const complaints = card(
      render({ complaintRate: 0.0002, complaintSent: 8_000 }, LATE_DAYS),
      "Complaint rate",
    );
    const bars = [
      ...complaints.matchAll(/height:(\d+)px;background:var\(--ms-warn\);opacity:([\d.]+)/g),
    ].map((m) => [Number(m[1]), Number(m[2])]);
    // A day with nothing sent keeps its stub and has nothing left to collect.
    expect(bars).toEqual([
      [106, 0.85],
      [2, 0.85],
      [42, 0.4],
      [2, 0.85],
      [2, 0.4],
    ]);
  });
});

describe("the complaint card's tip", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // jsdom lays nothing out: the line chart reads a width, the bars a box.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly measured: () => void) {}
        observe() {
          this.measured();
        }
        disconnect() {}
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(760);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 500, 120),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Hovers the complaint card's bar at `index` and returns the tip's two lines. */
  async function hover(index: number): Promise<(string | null)[]> {
    const complaints = [...container.querySelectorAll(".ms-kpi-card")].find((el) =>
      el.textContent?.includes("Complaint rate"),
    );
    const area = complaints?.querySelector<HTMLElement>("div[style*='touch-action']");
    if (!area) throw new Error("no complaint bars");
    await act(async () =>
      area.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: ((index + 0.5) * 500) / LATE_DAYS.length,
          clientY: 60,
          pointerType: "mouse",
        }),
      ),
    );
    const tip = [...document.body.children].find(
      (el): el is HTMLElement => el instanceof HTMLElement && el.style.position === "fixed",
    );
    return [...(tip?.children ?? [])].map((line) => line.textContent);
  }

  it("reads a count, never a rate, on a day nothing went out that could draw one", async () => {
    load({ complaintRate: 0.0002, complaintSent: 8_000 }, LATE_DAYS);
    await act(async () => root.render(createElement(MetricsView, { initial: data.initial })));
    expect(await hover(1)).toEqual([
      "Oct 13",
      "1 complaint · nothing sent to inboxes that report spam",
    ]);
    expect(await hover(3)).toEqual(["Oct 15", "Nothing sent to inboxes that report spam"]);
  });

  it("says complaints are still arriving on the newest days that sent mail", async () => {
    load({ complaintRate: 0.0002, complaintSent: 8_000 }, LATE_DAYS);
    await act(async () => root.render(createElement(MetricsView, { initial: data.initial })));
    expect(await hover(2)).toEqual([
      "Oct 14 · complaints still arriving",
      "0.02% · 1 of 5,000 to inboxes that report spam",
    ]);
    expect(await hover(0)).toEqual(["Oct 12", "0.05% · 1 of 2,000 to inboxes that report spam"]);
  });
});

describe("the hard-bounce card", () => {
  it("shows what a pause lift left out of the rate, only once there is something", () => {
    const quiet = card(render({ complaintRate: 0, complaintSent: 0 }), "Hard-bounce rate");
    expect(quiet).not.toContain("Left out after review");
    load({ complaintRate: 0, complaintSent: 0 });
    data.window = { ...(data.window as object), liftedHardBounced: 30 };
    const lifted = card(
      renderToStaticMarkup(createElement(MetricsView, { initial: data.initial })),
      "Hard-bounce rate",
    );
    expect(lifted).toMatch(/title="We reviewed these hard bounces with you[^"]*"/);
    // Over the same 15,000 sends the Hard bounced row divides by.
    expect(lifted).toMatch(/>Left out after review<.*?>not counted<.*?>30<.*?>0\.2%</s);
  });
});

describe("the score details", () => {
  it("rate hard bounces over the sends a lift left in the rate, judged once there are enough", () => {
    const details = {
      windowDays: 30,
      sent: 1_000,
      scoreTenths: 100,
      blendTenths: null,
      contentScoreTenths: null,
      outcomeScoreTenths: 100,
      governorCapTenths: 115,
      guardrailCapTenths: null,
      insufficientOutcomeData: false,
      complaintRate: 0,
      complaintSent: 1_000,
      complaintsJudged: true,
      hardBounceRate: 0.1,
      bounceSent: 50,
      bouncesJudged: false,
      factors: [],
      checksTotal: 20,
    };
    const render = (over: Partial<typeof details> = {}) => {
      data.details = { ...details, ...over };
      return renderToStaticMarkup(
        createElement(ScoreDetailsDrawer, { open: true, onClose: () => {} }),
      );
    };
    const few = render();
    expect(few).toContain(">over 50 sends<");
    expect(few).toContain(
      "Not enough sends left in the rate after the review to judge hard bounces yet.",
    );
    const enough = render({ bounceSent: 500, hardBounceRate: 0.01, bouncesJudged: true });
    expect(enough).toContain(">over 500 sends<");
    expect(enough).not.toContain("to judge hard bounces yet");
  });
});

describe("the rate cards", () => {
  it("name the risk line with a legend key on the headline's row, clear of the bars", () => {
    const html = render({ complaintRate: 0.0004, complaintSent: 5_000 });
    expect(card(html, "Complaint rate")).toMatch(
      />0\.04%<\/div><span class="ms-chart-key"[^>]*>Risk 0\.05%<\/span>/,
    );
    expect(card(html, "Hard-bounce rate")).toMatch(
      />0\.0%<\/div><span class="ms-chart-key"[^>]*>Risk 4%<\/span>/,
    );
  });
});

describe("the Sent and Received tabs", () => {
  const INTAKE = {
    heldByDay: { [DAYS[1] ?? ""]: 1, [DAYS[2] ?? ""]: 2 },
    held: 3,
    reasons: [
      { reason: "phishing", count: 2 },
      { reason: "failed_auth", count: 1 },
    ],
    released: 1,
    topInboxes: [
      { id: "inbox-1", address: "orders@in.example.com", received: 40 },
      { id: "inbox-2", address: "billing@in.example.com", received: 10 },
    ],
    heldApplies: true,
  };
  const NONE_HELD = { ...INTAKE, held: 0, reasons: [], released: 0 };

  /** The page of a team that received 60 emails in the window, 900 ever. */
  function page(
    over: { search?: string; sent?: boolean; received?: number; intake?: object } = {},
  ) {
    load({ complaintRate: 0, complaintSent: 0 });
    const received = over.received ?? 60;
    const counts = over.sent === false ? ZERO : { ...ZERO, sent: 5_000, delivered: 5_000 };
    const allTime = {
      allTimeSent: counts.sent,
      allTimeDelivered: counts.delivered,
      allTimeReceived: received * 15,
    };
    data.window = {
      ...(data.window as object),
      days: DAYS.map((day) => ({ ...counts, day, received: received / DAYS.length })),
      // A Free team's accepted counts its received mail too.
      totals: { ...counts, accepted: counts.sent + received, received },
      ...allTime,
    };
    data.initial = allTime;
    data.received = over.intake ?? INTAKE;
    data.search = over.search ?? "";
    data.asked = [];
    return renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
  }
  /** Each tab's label with its count, the open one marked. */
  const tabs = (html: string) =>
    [
      ...html.matchAll(
        /role="tab" aria-selected="(\w+)"[^>]*>([^<]+)(?:<span class="count">([^<]+))?/g,
      ),
    ].map(([, open, label, count]) => `${label} ${count}${open === "true" ? " (open)" : ""}`);

  /** The page as it paints before any query answers. */
  function firstPaint(over: Parameters<typeof page>[0]) {
    page(over);
    data.window = undefined;
    data.received = undefined;
    data.asked = [];
    return renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
  }

  afterEach(() => {
    data.search = "";
    data.stale = false;
    data.failed = [];
  });

  it("stand in the first paint, open where they will stay", () => {
    const open = (html: string) => /aria-selected="true"[^>]*>(\w+)/.exec(html)?.[1];
    expect(open(firstPaint({}))).toBe("Sent");
    expect(open(firstPaint({ sent: false }))).toBe("Received");
    expect(data.asked).toEqual(["metrics.window", "metrics.received"]);
    expect(firstPaint({ received: 0, search: "view=sent" })).not.toContain('role="tab');
  });

  it("keep a team whose sends fell out of the range, none delivered, on Sent", () => {
    page();
    data.window = {
      ...(data.window as object),
      totals: { ...ZERO, received: 60 },
      allTimeSent: 3,
      allTimeDelivered: 0,
    };
    const html = renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
    expect(tabs(html)).toEqual(["Sent 0 (open)", "Received 60"]);
    expect(html).not.toContain("No metrics yet.");
  });

  it("show what came in when the held and inbox counts can't be read", () => {
    page({ search: "view=received" });
    data.received = undefined;
    data.failed = ["metrics.received"];
    const html = renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
    expect(card(html, "Emails received — all-time")).toContain('href="/inboxes/received"');
    expect(html).not.toMatch(/held/i);
  });

  it("stay away until a team receives its first email, whatever the link says", () => {
    for (const search of ["", "view=received"]) {
      const html = page({ search, received: 0 });
      expect(html).not.toContain('role="tab');
      expect(card(html, "Sent")).toContain(">Deliverability rate<");
      expect(data.asked).not.toContain("metrics.received");
    }
    expect(page({ received: 0, sent: false })).toContain("No metrics yet.");
  });

  it("open a sending team on Sent, and on Received from its link, without the sending queries", () => {
    expect(tabs(page())).toEqual(["Sent 5,000 (open)", "Received 60"]);
    expect(data.asked).toEqual(["metrics.window", "metrics.health", "metrics.accountScore"]);
    const html = page({ search: "view=received" });
    expect(tabs(html)).toEqual(["Sent 5,000", "Received 60 (open)"]);
    expect(data.asked).toEqual(["metrics.window", "metrics.received"]);
    expect(html).not.toContain("Deliverability rate");
    expect(card(html, "Emails received — all-time")).toContain(">Received<");
  });

  it("open a team that only receives on Received, its Sent tab saying nothing was sent", () => {
    expect(tabs(page({ sent: false }))).toEqual(["Sent 0", "Received 60 (open)"]);
    const sent = page({ sent: false, search: "view=sent" });
    expect(tabs(sent)).toEqual(["Sent 0 (open)", "Received 60"]);
    expect(sent).toContain("No metrics yet.");
  });

  it("keep their place and numbers while another range loads", () => {
    page({ search: "view=received" });
    data.stale = true;
    const html = renderToStaticMarkup(createElement(MetricsView, { initial: data.initial }));
    expect(tabs(html)).toEqual(["Sent 5,000", "Received 60 (open)"]);
    expect(html).not.toContain("Emails received — all-time");
  });

  it("break held mail down by reason, beside the busiest inboxes", () => {
    const html = page({ search: "view=received" });
    const held = html.split('class="ms-kpi-card"').at(-1) ?? "";
    expect(held).toContain(">of received<");
    expect(held).toMatch(/>Held<.*?>3<.*?>5\.0%</s);
    expect(held).toMatch(/>Phishing<.*?>2<.*?>Failed authentication<.*?>1</s);
    expect(held).toMatch(/>Released after review<.*?>1</s);
    const top = card(html, "Top inboxes");
    expect(top).toMatch(/href="\/inboxes\/inbox-1"[^>]*>orders@in\.example\.com<.*?>40</s);
    expect(top).toMatch(/href="\/inboxes\/received"[^>]*><span>See all received mail</);
    const quiet = page({ search: "view=received", intake: NONE_HELD });
    expect(quiet).toContain("Nothing was held in this period.");
    expect(quiet).not.toContain("Released after review");
  });

  it("say nothing of held mail to a team whose inboxes never hold it", () => {
    const html = page({
      search: "view=received",
      intake: { ...NONE_HELD, heldApplies: false },
    });
    expect(html).not.toMatch(/held/i);
    expect(html).toContain("Top inboxes");
  });

  it("drop Top inboxes, never the link to the mail, when it all came to no inbox", () => {
    const html = page({
      search: "view=received",
      intake: { ...NONE_HELD, heldApplies: false, topInboxes: [] },
    });
    expect(html).not.toContain("Top inboxes");
    expect(html).toContain('href="/inboxes/received"');
  });
});
