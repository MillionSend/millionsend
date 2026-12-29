// @vitest-environment jsdom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxDetail } from "@/app/(dashboard)/inboxes/parts";
import type { MailyEditorCompact } from "@/components/maily-editor";
import { formatDayTime } from "@/lib/format";
import { laterMornings } from "@/lib/send-later";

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
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
// The thread as the server answers it and whether its last read failed, what
// each mutation was sent, the ones that fail, by procedure, and the answers
// kept waiting while `held` is a list.
const server = vi.hoisted(() => ({
  thread: {} as Record<string, unknown> | undefined,
  threadFailed: false,
  messages: [] as unknown[],
  drafts: [] as { id: string }[],
  hasNextPage: false,
  refetchInterval: undefined as unknown,
  calls: [] as [string, Record<string, unknown>][],
  fail: {} as Record<string, string>,
  held: null as (() => void)[] | null,
}));
vi.mock("@tanstack/react-query", async () => {
  const { useEffect, useRef, useState } = await import("react");
  const client = { invalidateQueries: () => {} };
  type Settled = (result: unknown, variables: unknown) => void;
  return {
    useQuery: ({ path }: { path: string }) => ({
      isError: path === "inboxes.threads.get.queryOptions" && server.threadFailed,
      data: {
        "inboxes.threads.get.queryOptions": server.thread,
        "inboxes.labels.list.queryOptions": [],
        "inboxes.addresses.queryOptions": [],
        "inboxes.drafts.list.queryOptions": { items: server.drafts },
        "inboxes.drafts.get.queryOptions": server.drafts[0],
      }[path],
    }),
    useInfiniteQuery: ({ refetchInterval }: { refetchInterval: () => number | false }) => {
      server.refetchInterval = refetchInterval;
      return {
        data: { pages: [{ items: server.messages }] },
        hasNextPage: server.hasNextPage,
        isPending: false,
      };
    },
    useMutation: (options: {
      path: string;
      onSuccess?: Settled;
      onError?: (error: Error) => void;
    }) => {
      const [isPending, setPending] = useState(false);
      const latest = useRef(options);
      latest.current = options;
      const mounted = useRef(true);
      useEffect(
        () => () => {
          mounted.current = false;
        },
        [],
      );
      return {
        mutate: (variables: Record<string, unknown>, once?: { onSuccess?: Settled }) => {
          const procedure = options.path.replace(/^inboxes\.|\.mutationOptions$/g, "");
          server.calls.push([procedure, variables]);
          const failure = server.fail[procedure];
          const settle = () => {
            setPending(false);
            if (failure) return latest.current.onError?.(new Error(failure));
            latest.current.onSuccess?.({ kind: "sent" }, variables);
            // As the library does: one call's own callback goes with its component.
            if (mounted.current) once?.onSuccess?.({ kind: "sent" }, variables);
          };
          if (!server.held) return settle();
          setPending(true);
          server.held.push(settle);
        },
        isPending,
        error: null,
      };
    },
    useQueryClient: () => client,
  };
});
// Each procedure helper answers with its path and the options it was given.
vi.mock("@/lib/trpc", () => {
  const at = (path: string): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => at(path ? `${path}.${String(key)}` : String(key)),
      apply: (_, __, [input, options]) => ({ ...input, ...options, path }),
    });
  const root = at("");
  return { useTRPC: () => root };
});
// The editor as a plain field: what it is seeded with, what it reports, the
// contenteditable a composer looks for to focus it, and the files its
// paperclip picks (message-editor.test.ts mounts the real one).
const picked = vi.hoisted(() => ({ files: [] as File[] }));
vi.mock("@/components/maily-editor/lazy", () => ({
  MessageEditor: (p: {
    value: { html: string };
    onChange: (change: { document: null; html: string }) => void;
    compact: MailyEditorCompact;
  }) =>
    createElement(
      Fragment,
      null,
      createElement("input", {
        contentEditable: true,
        "aria-label": p.compact.ariaLabel,
        defaultValue: p.value.html,
        autoFocus: p.compact.autoFocus,
        onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
          p.onChange({ document: null, html: event.target.value }),
      }),
      p.compact.onAttach &&
        createElement(
          "button",
          { type: "button", onClick: () => p.compact.onAttach?.(picked.files) },
          "Attach files",
        ),
      p.compact.footer,
    ),
}));

const { ThreadPane } = await import("@/app/(dashboard)/inboxes/[id]/thread-pane");
const { ToastHost } = await import("@/components/toast");
const { setReadOnly } = await import("@/lib/read-only");
const { RECEIVED_DOWNLOAD_TTL_MS } = await import("@millionsend/core");

const inbox = {
  id: "i1",
  kind: "human",
  name: "Support",
  from_name: "Acme support",
  email_address: "support@acme.example",
  receiving_address: null,
  reply_from: null,
  shared: false,
  expired: false,
  signature: "Ana Souza\nAcme support",
};
const at = "2026-10-05T12:00:00.000Z";
const base = {
  cc: [] as string[],
  bcc: [] as string[],
  reply_to: [] as string[],
  subject: "Re: Order 8841",
  html: null,
  attachments: [] as unknown[],
  received_at: at,
};
const received = (id: string, from: string, fields: object = {}, verdict = "clean") => ({
  ...base,
  id,
  direction: "inbound",
  from,
  to: ["support@acme.example"],
  text: `Written by ${from}`,
  virus_verdict: "pass",
  raw_url: `https://api.acme.example/raw/${id}`,
  quotable: verdict === "clean",
  screening: {
    verdict,
    sender_trust: "external",
    reasons: [],
    quarantine_reason: verdict === "quarantined" ? "phishing" : null,
    injection_score: null,
    phishing_score: null,
    released_at: null,
  },
  ...fields,
});
const sent = (id: string, to: string[], fields: object = {}) => ({
  ...base,
  id,
  direction: "outbound",
  from: "Acme support <support@acme.example>",
  to,
  text: "On its way.",
  status: "delivered",
  forward_of: null,
  quotable: true,
  scheduled_at: null,
  ...fields,
});
const LEO = "Leo Weber <leo@northwind.example>";
const MIA = "Mia Lima <mia@northwind.example>";

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom lays nothing out, so it has no scrolling to do.
  Element.prototype.scrollIntoView = () => {};
  localStorage.clear();
  onClose.mockReset();
  push.mockReset();
  Object.assign(server, {
    threadFailed: false,
    messages: [],
    drafts: [],
    hasNextPage: false,
    calls: [],
    fail: {},
    held: null,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setReadOnly(false);
  vi.unstubAllGlobals();
});

async function open(
  messages: unknown[],
  { folder = "inbox", ...fields }: Partial<InboxDetail> & { folder?: string } = {},
) {
  server.messages = messages;
  server.thread = { id: "t1", subject: "Order 8841", folder, read: true, labels: [] };
  await act(async () =>
    root.render(
      createElement(
        "div",
        null,
        createElement(ThreadPane, {
          inbox: { ...inbox, ...fields } as InboxDetail,
          threadId: "t1",
          onClose,
        }),
        createElement(ToastHost),
      ),
    ),
  );
}

const $ = <T extends Element = HTMLElement>(selector: string, within: ParentNode = document) =>
  within.querySelector<T & Element>(selector) as T;
const card = (id: string) => $(`[data-message="${id}"]`);
const buttons = (within: ParentNode = document) => [...within.querySelectorAll("button")];
/** A button on screen by its words or its label, the first of them. */
const button = (name: string, within: ParentNode = document) =>
  buttons(within).find(
    (el) =>
      !el.closest("[hidden]") &&
      (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().startsWith(name),
  ) as HTMLButtonElement;
const reply = () => $<HTMLInputElement>('input[aria-label="Message"]');
const note = () => $<HTMLInputElement>('input[aria-label="Note"]');
const forwardBox = () => $('section[aria-label="Forward"]');
/** The reply box, which a forward hides and never takes away. */
const replyBox = () => reply()?.closest("section > div") as HTMLElement;
const primary = (box: HTMLElement) => $<HTMLButtonElement>(".ms-btn-primary", box);
const toast = () => $(".ms-toast")?.textContent;
const last = () => server.calls.at(-1);
/** The server answers what it was sent while `held`. */
const answered = () =>
  act(async () => {
    for (const settle of server.held?.splice(0) ?? []) settle();
  });
/** The page is left and opened again, with only this browser's storage kept. */
async function reload(messages: unknown[]) {
  await act(async () => root.unmount());
  root = createRoot(container);
  await open(messages);
}

async function type(field: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => field.focus());
  await act(async () => {
    setter?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}
/** The press moves focus first, unless the button keeps it where it was; then the click lands. */
async function click(target: HTMLElement) {
  await act(async () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    if (target.dispatchEvent(down)) target.focus();
  });
  await act(async () => target.click());
}
async function pick(menu: string, item: string, within: ParentNode = document) {
  await click(button(menu, within));
  await click(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.startsWith(item),
    ) as HTMLElement,
  );
}

describe("answering a message", () => {
  it("answers the message picked, with its copies and its quote, keeping what was written", async () => {
    await open([
      received("m1", LEO, { reply_to: ["desk@northwind.example"] }),
      received("m2", MIA),
    ]);
    expect(replyBox().textContent).toContain("To mia@northwind.example");
    expect(replyBox().textContent).toContain("SignatureAna Souza\nAcme support");
    await type(reply(), "It ships today.");
    await click(button("Reply", card("m1")));
    expect(document.activeElement).toBe(reply());
    expect(reply().value).toBe("It ships today.");
    expect(replyBox().textContent).toContain("To desk@northwind.example");

    await click(button("Cc / Bcc"));
    // Still being typed as Reply is pressed.
    await type($("#reply-cc"), "ops@acme.example");
    await click(primary(replyBox()));
    expect(last()).toEqual([
      "reply",
      {
        inboxId: "i1",
        threadId: "t1",
        emailId: "m1",
        html: "It ships today.",
        text: "It ships today.",
        replyAll: false,
        cc: ["ops@acme.example"],
        bcc: [],
        quote: true,
      },
    ]);
    // Sent, the box is empty, focused, and back to the newest message.
    expect(toast()).toContain("Sent.");
    expect(document.activeElement).toBe(reply());
    expect(reply().value).toBe("");
    expect($("#reply-cc")).toBeNull();
    expect(replyBox().textContent).toContain("To mia@northwind.example");
  });

  it("stays on the message picked while the reply before it was still going out", async () => {
    server.held = [];
    await open([received("m1", LEO), received("m2", MIA)]);
    await type(reply(), "Hello, Mia");
    await press("Enter", { metaKey: true });
    await click(button("Reply", card("m1")));
    await answered();
    expect(reply().value).toBe("");
    expect(replyBox().textContent).toContain("To leo@northwind.example");
    await type(reply(), "Hello, Leo");
    await click(primary(replyBox()));
    expect(last()?.[1]).toMatchObject({ emailId: "m1", text: "Hello, Leo" });
    await answered();
    expect(replyBox().textContent).toContain("To mia@northwind.example");
  });

  it("keeps a reply being written on its message as newer mail comes in", async () => {
    const newer = [received("m1", LEO), received("m2", MIA)];
    await open([received("m1", LEO)]);
    await open(newer);
    // Nothing written yet: the newest is the one to answer.
    expect(replyBox().textContent).toContain("To mia@northwind.example");
    await open([received("m1", LEO)]);
    await type(reply(), "Between us");
    await open(newer);
    expect(replyBox().textContent).toContain("To leo@northwind.example");
    // Nor does a thread that grew past the page loaded take the box away.
    server.hasNextPage = true;
    await open([received("m1", LEO)]);
    expect(reply().value).toBe("Between us");
    server.hasNextPage = false;
    await open(newer);
    await click(primary(replyBox()));
    expect(last()?.[1]).toMatchObject({ emailId: "m1", text: "Between us" });
    expect(replyBox().textContent).toContain("To mia@northwind.example");
  });

  it("restores a reply to whom it was written, with its copies", async () => {
    const messages = [received("m1", LEO), received("m2", MIA)];
    await open(messages);
    await click(button("Reply", card("m1")));
    await type(reply(), "Leo, between us");
    await click(button("Cc / Bcc"));
    await type($("#reply-bcc"), "log@acme.example");
    await press("Enter");
    await reload(messages);
    expect(replyBox().textContent).toContain("To mia@northwind.example");
    await click(button("Restore"));
    expect(replyBox().textContent).toContain("To leo@northwind.example");
    await click(primary(replyBox()));
    expect(last()?.[1]).toMatchObject({
      emailId: "m1",
      text: "Leo, between us",
      bcc: ["log@acme.example"],
    });

    // One stored before drafts kept more than the text.
    await act(async () => root.render(null));
    localStorage.setItem(
      "ms-draft:inbox-reply:t1",
      JSON.stringify({ savedAt: Date.now(), data: "An older one" }),
    );
    await open(messages);
    await click(button("Restore"));
    expect(reply().value).toBe("An older one");
    expect(replyBox().textContent).toContain("To mia@northwind.example");
  });

  it("sends without the quote once it is unticked, and never offers one of flagged mail", async () => {
    await open([received("m1", LEO, {}, "suspicious"), received("m2", MIA)]);
    const quote = () => $<HTMLInputElement>('input[type="checkbox"]', replyBox());
    expect(quote().checked).toBe(true);
    await click(quote());
    await type(reply(), "Thanks!");
    await press("Enter", { metaKey: true });
    expect(last()?.[1]).toMatchObject({ emailId: "m2", quote: false });
    // On again for the next one.
    expect(quote().checked).toBe(true);

    await click(button("Reply", card("m1")));
    expect(quote()).toBeNull();
    await type(reply(), "Who is this?");
    await click(primary(replyBox()));
    expect(last()?.[1]).toMatchObject({ emailId: "m1", quote: false });
  });

  it("schedules a reply, and never on the shared domain", async () => {
    await open([received("m1", LEO)]);
    await type(reply(), "Good morning!");
    await pick("Send later", "Tomorrow morning");
    const { tomorrow } = laterMornings(new Date());
    expect(last()?.[1]).toMatchObject({ emailId: "m1", scheduledAt: tomorrow });
    expect(toast()).toContain(`Scheduled for ${formatDayTime(tomorrow, "en")}.`);

    await open([received("m1", LEO)], { shared: true });
    expect(button("Send later")).toBeUndefined();
  });
});

describe("forwarding a message", () => {
  it("sends the note, copies and subject, then answers the customer again", async () => {
    await open([
      received("m1", LEO, { attachments: [{ id: "a1", filename: "label.pdf", size: 2048 }] }),
    ]);
    await type(reply(), "Half a reply");
    await click(button("Forward", card("m1")));
    // The reply waits behind it, whole.
    expect(replyBox().closest("[hidden]")).not.toBeNull();
    expect(document.activeElement?.id).toBe("forward-to");
    const original = forwardBox().textContent;
    for (const text of ["FromLeo Weber <leo@northwind.example>", "SubjectRe: Order 8841"]) {
      expect(original).toContain(text);
    }
    expect(original).toContain("label.pdf");
    expect(original).not.toContain("Written by");
    await click(button("Show original"));
    expect(forwardBox().textContent).toContain(`Written by ${LEO}`);

    // Nobody to send it to yet: the button asks for one.
    await click(primary(forwardBox()));
    expect(server.calls).toEqual([]);
    expect(document.activeElement?.id).toBe("forward-to");
    await click(button("Cc / Bcc", forwardBox()));
    await type($("#forward-bcc"), "log@acme.example");
    await type(note(), "Can you check this order?");
    const subject = $<HTMLInputElement>("#forward-subject");
    expect(subject.value).toBe("Fwd: Re: Order 8841");
    await type(subject, "Order 8841: please check");
    await type($("#forward-to"), "drivers@acme.example");
    await click(primary(forwardBox()));
    expect(last()).toEqual([
      "forward",
      {
        inboxId: "i1",
        threadId: "t1",
        emailId: "m1",
        to: ["drivers@acme.example"],
        cc: [],
        bcc: ["log@acme.example"],
        subject: "Order 8841: please check",
        html: "Can you check this order?",
        text: "Can you check this order?",
        mode: "inline",
      },
    ]);
    expect(toast()).toContain("Forwarded.");
    expect(forwardBox()).toBeNull();
    expect(document.activeElement).toBe(reply());
    expect(reply().value).toBe("Half a reply");

    // The forward is the newest message now, and still not whom a reply answers.
    await open([
      received("m1", LEO),
      sent("m2", ["drivers@acme.example"], {
        forward_of: "m1",
        quotable: false,
        subject: "Order 8841: please check",
      }),
    ]);
    expect(card("m2").textContent).toContain("to drivers@acme.example");
    expect(card("m2").textContent).toContain("Forwarded");
    expect(replyBox().textContent).toContain("To leo@northwind.example");
  });

  it("leaves another message's forward open as the one before it goes out", async () => {
    server.held = [];
    await open([received("m1", LEO), received("m2", MIA)]);
    await click(button("Forward", card("m1")));
    await type($("#forward-to"), "drivers@acme.example");
    await click(primary(forwardBox()));
    await click(button("Forward", card("m2")));
    await type($("#forward-to"), "ops@acme.example");
    await press("Enter");
    await answered();
    expect(toast()).toContain("Forwarded.");
    expect(document.activeElement?.id).toBe("forward-to");
    await click(primary(forwardBox()));
    expect(last()?.[1]).toMatchObject({ emailId: "m2", to: ["ops@acme.example"] });
    await answered();
    expect(forwardBox()).toBeNull();
  });

  it("passes received mail on as a file, and mail the inbox sent only inline", async () => {
    await open([received("m1", LEO), sent("m2", ["leo@northwind.example"])]);
    await click(button("Email actions", card("m2")));
    expect($('[role="menu"]').textContent).toBe("Open email");
    await click($('[role="menuitem"]'));
    expect(push).toHaveBeenCalledWith("/emails/m2");
    await click(button("Forward", card("m2")));
    expect(button("Forward as", forwardBox())).toBeUndefined();

    await pick("Email actions", "Forward as .eml file", card("m1"));
    expect(forwardBox().textContent).toContain("An attached .eml file");
    await type($("#forward-to"), "ops@acme.example");
    await press("Enter", { metaKey: true });
    expect(last()?.[1]).toMatchObject({ emailId: "m1", mode: "attachment" });
  });

  it("offers the note again after its tab was closed", async () => {
    await open([received("m1", LEO)]);
    await click(button("Forward", card("m1")));
    await type(note(), "Can you check this order?");
    await reload([received("m1", LEO)]);
    await click(button("Forward", card("m1")));
    expect(note().value).toBe("");
    await click(button("Restore"));
    expect(note().value).toBe("Can you check this order?");
    expect(document.activeElement).toBe(note());
    // Forwarded, it leaves nothing behind.
    await type($("#forward-to"), "ops@acme.example");
    await click(primary(forwardBox()));
    await act(async () => root.render(null));
    expect(localStorage.length).toBe(0);
  });

  it("works on the cards on screen before the newest messages load", async () => {
    server.hasNextPage = true;
    await open([received("m1", LEO), received("m2", MIA)]);
    expect(reply()).toBeNull();
    await click(button("Forward", card("m1")));
    // No reply box to go back to: focus returns to the card.
    await click(button("Close", forwardBox()));
    expect(document.activeElement).toBe(button("Email actions", card("m1")));
    expect(reply()).toBeNull();

    await click(button("Reply", card("m1")));
    expect(document.activeElement).toBe(reply());
    await type(reply(), "On it.");
    await click(primary(replyBox()));
    expect(last()?.[1]).toMatchObject({ emailId: "m1" });
    expect(replyBox().textContent).toContain("To leo@northwind.example");
  });
});

describe("attaching files", () => {
  async function attach(within: ParentNode, ...files: File[]) {
    picked.files = files;
    await click(button("Attach files", within));
  }
  const pdf = new File(["%PDF"], "label.pdf", { type: "application/pdf" });
  const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
  const asSent = { filename: "label.pdf", content: btoa("%PDF"), contentType: "application/pdf" };

  it("sends the files picked, without one taken off again, and lets none change on the way", async () => {
    await open([received("m1", LEO)]);
    await type(reply(), "The label is attached.");
    await attach(replyBox(), pdf, notes);
    expect(replyBox().textContent).toContain("label.pdf");
    await click(button("Remove notes.txt"));
    server.held = [];
    await click(primary(replyBox()));
    await vi.waitFor(() => expect(last()?.[0]).toBe("reply"));
    expect(last()?.[1].attachments).toEqual([asSent]);
    expect(button("Remove label.pdf").disabled).toBe(true);
    await answered();
    await vi.waitFor(() => expect(replyBox().textContent).not.toContain("label.pdf"));
  });

  it("offers no paperclip on a forward, which carries the original's files", async () => {
    await open([received("m1", LEO)]);
    await click(button("Forward", replyBox()));
    expect(button("Attach files", forwardBox())).toBeUndefined();
  });

  it("keeps a held draft's files until they are removed, then takes new ones", async () => {
    server.drafts = [
      {
        id: "d1",
        thread_id: "t1",
        status: "pending_approval",
        approval_reasons: [],
        created_at: at,
        html: "<p>Hello</p>",
        text: "Hello",
        attachments: [{ id: "a1", filename: "old.pdf", size: 10 }],
      } as { id: string },
    ];
    await open([]);
    await click(button("Edit"));
    expect(container.textContent).toContain("old.pdf");
    expect(button("Attach files")).toBeUndefined();
    await click(button("Remove files"));
    expect(container.textContent).not.toContain("old.pdf");
    await attach(container, pdf);
    await click(button("Save"));
    await vi.waitFor(() => expect(last()?.[0]).toBe("drafts.update"));
    expect(last()?.[1].patch).toMatchObject({ attachments: [asSent] });
  });
});

describe("what a message offers", () => {
  const offered = (id: string) =>
    buttons($("header", card(id))).map((el) => el.getAttribute("aria-label"));

  it("holds back Reply and Forward on held mail, and Forward and downloads on malware", async () => {
    const file = { id: "a1", filename: "order.zip", size: 10 };
    const link = "https://api.acme.example/files/a1";
    await open([
      received("clean", LEO, { attachments: [{ ...file, download_url: link }] }),
      received("held", LEO, {}, "quarantined"),
      received("pending", LEO, {}, "pending"),
      received(
        "virus",
        LEO,
        { virus_verdict: "fail", raw_url: null, attachments: [{ ...file, download_url: null }] },
        "released",
      ),
    ]);
    expect(offered("clean")).toEqual(["Reply", "Forward", "Email actions"]);
    const download = $<HTMLAnchorElement>("a.ms-chip", card("clean"));
    expect([download.href, download.getAttribute("aria-label")]).toEqual([
      link,
      "Download order.zip",
    ]);
    expect(offered("held")).toEqual(["Email actions"]);
    expect(offered("pending")).toEqual(["Email actions"]);
    expect(offered("virus")).toEqual(["Reply", "Email actions"]);
    expect($("a.ms-chip", card("virus"))).toBeNull();
    expect(card("virus").textContent).toContain("order.zip10 B");
    expect(card("virus").textContent).toContain(en.inboxes.downloadsBlocked);
    await click(button("Email actions", card("virus")));
    expect($('[role="menu"]').textContent).toBe("Open email");
  });

  it("sends nothing from an expired inbox or a support view", async () => {
    await open([received("m1", LEO)], { expired: true });
    expect(offered("m1")).toEqual(["Email actions"]);
    expect(reply()).toBeNull();
    setReadOnly(true);
    await open([received("m1", LEO)]);
    expect(offered("m1")).toEqual(["Email actions"]);
    expect(reply()).toBeNull();
  });

  it("names everyone a send went to", async () => {
    await open([sent("m1", ["leo@northwind.example"], { cc: ["mia@northwind.example"] })]);
    const line = [...card("m1").querySelectorAll<HTMLElement>(".ms-tooltip-trigger")].find(
      (el) => el.textContent === "to leo@northwind.example +1",
    ) as HTMLElement;
    await act(async () => line.focus());
    expect($('[role="tooltip"]').textContent).toBe(
      "To leo@northwind.example\nCc mia@northwind.example",
    );
  });

  it("cancels a send still waiting for its time, or says it already went out", async () => {
    const scheduled_at = "2026-10-06T11:00:00.000Z";
    const waiting = sent("m2", ["leo@northwind.example"], { status: "queued", scheduled_at });
    await open([received("m1", LEO), waiting]);
    // It reached no one yet, so nothing answers it.
    expect(offered("m2")).toEqual(["Forward", "Email actions"]);
    expect(replyBox().textContent).toContain("To leo@northwind.example");
    expect(card("m2").textContent).toContain(`Goes out ${formatDayTime(scheduled_at, "en")}`);
    server.fail.cancelScheduled = "already_sent";
    await click(button("Cancel sending"));
    expect(toast()).toContain("Too late to cancel: it already went out.");
    server.fail = {};
    await click(button("Cancel sending"));
    expect(last()).toEqual(["cancelScheduled", { inboxId: "i1", emailId: "m2" }]);
    expect(document.activeElement).toBe(button("Email actions", card("m2")));
    await open([received("m1", LEO), { ...waiting, status: "canceled", scheduled_at: null }]);
    expect(card("m2").textContent).toContain("Canceled. It won't be sent.");
    expect(button("Cancel sending")).toBeUndefined();
  });
});

describe("the pane itself", () => {
  it("keeps what is being written when a refetch of the thread fails", async () => {
    await open([received("m1", LEO)]);
    await click(button("Forward", card("m1")));
    await type($("#forward-to"), "ops@acme.example");
    await press("Enter");
    server.threadFailed = true;
    await open([received("m1", LEO)]);
    expect(forwardBox().textContent).toContain("ops@acme.example");
    expect(container.textContent).not.toContain(en.inboxes.threadError);
  });

  it("reads the messages again before their download links lapse, never under a support view", async () => {
    await open([received("m1", LEO)]);
    const interval = server.refetchInterval as () => number | false;
    expect(interval()).toBeGreaterThan(0);
    expect(interval()).toBeLessThan(RECEIVED_DOWNLOAD_TTL_MS);
    setReadOnly(true);
    expect(interval()).toBe(false);
  });

  it("moves a thread back with Undo, except to Sent", async () => {
    await open([received("m1", LEO)], { folder: "archive" });
    await pick("Move", "Trash");
    expect(last()).toEqual(["threads.update", { inboxId: "i1", threadId: "t1", folder: "trash" }]);
    expect(toast()).toContain("Thread moved to Trash.");
    expect(onClose).toHaveBeenCalledOnce();
    await click(button("Undo"));
    expect(last()?.[1]).toEqual({ inboxId: "i1", threadId: "t1", folder: "archive" });

    await open([sent("m1", ["leo@northwind.example"])], { folder: "sent" });
    await pick("Move", "Archive");
    expect(toast()).toContain("Thread moved to Archive.");
    expect(button("Undo")).toBeUndefined();
  });

  it("closes the innermost thing on Esc, and nothing that holds what was written", async () => {
    await open([received("m1", LEO)]);
    const esc = async () => {
      await act(async () => button("Email actions", card("m1")).focus());
      await press("Escape");
    };
    await click(button("Forward", card("m1")));
    await esc();
    expect(forwardBox()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await click(button("Forward", card("m1")));
    await type(note(), "See below");
    await esc();
    expect(forwardBox()).not.toBeNull();
    await click(button("Back to reply", forwardBox()));

    await type(reply(), "Half a reply");
    await esc();
    expect(onClose).not.toHaveBeenCalled();
    await type(reply(), "");
    await esc();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
