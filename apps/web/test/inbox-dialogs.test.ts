// @vitest-environment jsdom

import { act, createElement, Fragment, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxDetail } from "@/app/(dashboard)/inboxes/parts";
import type { MailyEditorCompact } from "@/components/maily-editor";

const en = {
  inboxes: (await import("../messages/en/inboxes.json")).default,
  emails: (await import("../messages/en/emails.json")).default,
  common: (await import("../messages/en/common.json")).default,
};

// The real English catalogs, so the test reads what a customer reads.
vi.mock("next-intl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-intl")>();
  // One translator per namespace, as the real hook keeps it across renders.
  const made: Record<string, unknown> = {};
  return {
    ...actual,
    useLocale: () => "en",
    useTranslations: (namespace: keyof typeof en) => {
      made[namespace] ??= actual.createTranslator({ locale: "en", messages: en, namespace });
      return made[namespace];
    },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  useParams: () => ({ id: "e1" }),
}));
// What each query answers, by procedure path; the mutations asked for; and what
// one does to the data as it succeeds. A mutation answers at once.
const rq = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  calls: [] as [string, unknown][],
  effect: {} as Record<string, () => void>,
  heard: new Set<() => void>(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { path: string }) => ({
    data: useSyncExternalStore(
      (callback) => {
        rq.heard.add(callback);
        return () => rq.heard.delete(callback);
      },
      () => rq.data[options.path],
    ),
  }),
  useMutation: (options: { path: string; onSuccess?: (result: unknown) => void }) => ({
    mutate: (variables: unknown) => {
      rq.calls.push([options.path, variables]);
      rq.effect[options.path]?.();
      options.onSuccess?.({ kind: "sent" });
      for (const callback of rq.heard) callback();
    },
    reset: () => {},
    isPending: false,
    error: null,
  }),
  useQueryClient: () => ({ invalidateQueries: () => {}, removeQueries: () => {} }),
}));
// Each procedure helper answers with its path and the options it was given.
vi.mock("@/lib/trpc", () => {
  const at = (path: string): unknown =>
    new Proxy(() => {}, {
      get: (_, key) => at(path ? `${path}.${String(key)}` : String(key)),
      apply: (_, __, [options]) => ({ ...options, path }),
    });
  const root = at("");
  return { useTRPC: () => root };
});
// The editor's html as a plain field: what it is seeded with, what it reports,
// and the files its paperclip picks (message-editor.test.ts mounts the real one).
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
        "aria-label": p.compact.ariaLabel,
        contentEditable: true,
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

const { ReviewTab } = await import("@/app/(dashboard)/inboxes/[id]/review-tab");
const { EditDialog } = await import("@/app/(dashboard)/inboxes/[id]/edit-dialog");
const { ReceivedEmailView } = await import(
  "@/app/(dashboard)/inboxes/received/[id]/received-email"
);
const { ConfirmDialogHost } = await import("@/components/confirm-dialog");

const t = en.inboxes;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rq.data = {};
  rq.calls = [];
  rq.effect = {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (...children: React.ReactNode[]) =>
  act(async () =>
    root.render(createElement("div", null, ...children, createElement(ConfirmDialogHost))),
  );
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent?.trim().startsWith(name) || el.getAttribute("aria-label") === name,
  ) as HTMLButtonElement;
const field = <T extends Element = HTMLInputElement>(name: string) =>
  document.querySelector<T>(`[aria-label="${name}"], #${name}`) as T;
const click = (target: HTMLElement) =>
  act(async () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    if (target.dispatchEvent(down)) target.focus();
    target.click();
  });
const press = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
    );
  });
async function type(target: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const proto = Object.getPrototypeOf(target) as object;
  await act(async () => target.focus());
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(target, text);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("a draft with no thread, in Needs review", () => {
  const LIST = "inboxes.drafts.list.queryOptions";
  const inbox = { id: "i1", kind: "agent", expired: false } as InboxDetail;
  const draft = {
    id: "d1",
    status: "pending_approval",
    to: ["ana@northwind.example"],
    cc: ["ops@northwind.example"],
    subject: "Your quote",
    snippet: null,
    thread_id: null,
    approval_reasons: ["send_policy"],
    answered_from: null,
  };
  const subject = () => button("Your quote", container);
  const mount = async () => {
    rq.data = {
      [LIST]: { items: [draft] },
      "inboxes.quarantine.list.queryOptions": { items: [] },
      "inboxes.drafts.get.queryOptions": {
        ...draft,
        html: null,
        text: "Here is the quote you asked for.",
        attachments: [],
        created_at: new Date().toISOString(),
      },
    };
    await render(
      createElement("button", { type: "button", role: "tab", "aria-selected": true }, "tab"),
      createElement(ReviewTab, { inbox }),
    );
    await click(subject());
  };

  it("opens from its subject on whom it goes to and what it says, and hands focus back", async () => {
    await mount();
    const [dialog] = dialogs();
    expect(dialog?.querySelector("h2")?.textContent).toBe("Your quote");
    expect(dialog?.textContent).toContain("To ana@northwind.example");
    expect(dialog?.textContent).toContain("Cc ops@northwind.example");
    expect(dialog?.textContent).toContain("Here is the quote you asked for.");
    await press("Escape");
    expect(dialogs()).toHaveLength(0);
    expect(document.activeElement).toBe(subject());
  });

  it("closes once the draft is decided, leaving focus on the tab, but not on a save", async () => {
    await mount();
    await click(button(t.draft.edit));
    await type(field(t.compose.message), "Here is the new quote.");
    await click(button(t.draft.save));
    expect(rq.calls.at(-1)?.[0]).toBe("inboxes.drafts.update.mutationOptions");
    expect(dialogs()).toHaveLength(1);

    rq.effect["inboxes.drafts.approve.mutationOptions"] = () => {
      rq.data[LIST] = { items: [] };
    };
    await click(button(t.draft.approve, dialogs()[0]));
    expect(rq.calls.at(-1)).toEqual([
      "inboxes.drafts.approve.mutationOptions",
      { inboxId: "i1", draftId: "d1" },
    ]);
    expect(dialogs()).toHaveLength(0);
    expect(document.activeElement?.textContent).toBe("tab");
  });

  it("asks before it drops an edit, and Esc closes that question alone", async () => {
    await mount();
    await click(button(t.draft.edit));
    await press("Escape");
    expect(dialogs()).toHaveLength(2);
    expect(dialogs()[1]?.textContent).toContain(t.draft.closeEditing);
    await press("Escape");
    expect(dialogs()).toHaveLength(1);
    expect(document.activeElement).toBe(field(t.compose.message));
    await press("Escape");
    await click(button(t.close, dialogs()[1]?.querySelector("form") ?? document));
    expect(dialogs()).toHaveLength(0);
  });

  it("leaves Esc to the discard question over it", async () => {
    await mount();
    await click(button(t.draft.discard, dialogs()[0]));
    expect(dialogs()).toHaveLength(2);
    await press("Escape");
    expect(dialogs()).toHaveLength(1);
    expect(rq.calls).toEqual([]);
  });
});

describe("the signature in Edit inbox", () => {
  const saved = async (stored: string | null, typed?: string) => {
    await render(
      createElement(EditDialog, {
        inbox: { id: "i1", name: "Support", from_name: null, signature: stored } as InboxDetail,
        admin: true,
        open: true,
        onClose: () => {},
      }),
    );
    const box = field<HTMLTextAreaElement>("inbox-edit-signature");
    expect(box.value).toBe(stored ?? "");
    if (typed !== undefined) await type(box, typed);
    await click(button(t.edit.save));
    return rq.calls.at(-1)?.[1];
  };

  it("goes out trimmed when changed", async () => {
    expect(await saved(null, "Ana Souza\nAcme support\n")).toEqual({
      id: "i1",
      signature: "Ana Souza\nAcme support",
    });
  });
  it("is removed when emptied", async () => {
    expect(await saved("Ana", " ")).toEqual({ id: "i1", signature: "" });
  });
  it("stays out of a save that left it alone", async () => {
    expect(await saved("Ana", "Ana ")).toBeUndefined();
  });
});

it("saves the receiving switch of Edit inbox alone", async () => {
  await render(
    createElement(EditDialog, {
      inbox: { id: "i1", name: "Support", receiving: "enabled" } as InboxDetail,
      admin: true,
      open: true,
      onClose: () => {},
    }),
  );
  await click(button(t.edit.receiving));
  await click(button(t.edit.save));
  expect(rq.calls.at(-1)?.[1]).toEqual({ id: "i1", receiving: "disabled" });
});

describe("answering from a received email's page", () => {
  const SEND = {
    reply: "receiving.reply.mutationOptions",
    forward: "receiving.forward.mutationOptions",
  };
  const mount = async (membership: Record<string, unknown> | null) => {
    rq.data = {
      "inboxes.get.queryOptions": { email_address: "support@acme.example", signature: "Acme team" },
      "inboxes.addresses.queryOptions": ["ops@northwind.example"],
      "receiving.get.queryOptions": {
        id: "e1",
        from: "ana@northwind.example",
        fromName: "Ana",
        to: ["support@acme.example"],
        cc: [],
        replyTo: [],
        receivedFor: ["support@acme.example"],
        subject: "Order",
        messageId: "<e1@northwind.example>",
        sizeBytes: 10,
        attachmentCount: 0,
        authentication: { spf: "pass", dkim: "pass", dmarc: "pass", arc: "none" },
        authDetail: null,
        senderTrust: "external",
        spam: { verdict: "pass", score: 1, reasons: [] },
        virus: { verdict: "pass", signature: null },
        hiddenTextRemoved: false,
        heldCatchAll: false,
        envelope: { mailFrom: "", clientIp: "192.0.2.10", helo: "mx.example", tls: null },
        createdAt: new Date(),
        contentPurgedAt: null,
        memberships: membership
          ? [
              {
                inboxId: "i1",
                address: "support@acme.example",
                kind: "human",
                threadId: "t1",
                verdict: "clean",
                reasons: [],
                injectionScore: null,
                phishingScore: null,
                warning: null,
                deliveredAt: new Date(),
                ...membership,
              },
            ]
          : [],
        extracted: null,
        activity: [],
        webhook: null,
        html: null,
        text: "Hi",
        headers: null,
        rawUrl: null,
        attachments: [],
        hiddenBySupportView: false,
      },
    };
    await render(createElement(ReceivedEmailView));
  };
  const open = (name: string) => click(button(name, container));
  const submit = (name: string) => click(button(name, dialogs()[0]));
  const { reply, forward } = t.detail;

  it("keeps a forward's note out of the reply, and each as it was typed", async () => {
    await mount({});
    await open(forward);
    await type(field(t.compose.note), "For you to answer");
    await press("Escape");
    await open(reply);
    expect(field(t.compose.message).value).toBe("");
    await type(field(t.compose.message), "Thanks, Ana");
    await submit(reply);
    expect(rq.calls.at(-1)).toEqual([
      SEND.reply,
      { id: "e1", html: "Thanks, Ana", text: "Thanks, Ana", quote: true, inboxId: "i1" },
    ]);
    await open(forward);
    expect(field(t.compose.note).value).toBe("For you to answer");
  });

  it("sends a reply's files, and offers none on a forward, which carries its own", async () => {
    await mount({});
    await open(forward);
    expect(button("Attach files")).toBeUndefined();
    await press("Escape");
    await open(reply);
    await type(field(t.compose.message), "The invoice is attached.");
    picked.files = [new File(["%PDF"], "invoice.pdf", { type: "application/pdf" })];
    await click(button("Attach files"));
    expect(dialogs()[0]?.textContent).toContain("invoice.pdf");
    await submit(reply);
    await vi.waitFor(() => expect(rq.calls.at(-1)?.[0]).toBe(SEND.reply));
    expect(rq.calls.at(-1)?.[1]).toMatchObject({
      attachments: [
        { filename: "invoice.pdf", content: btoa("%PDF"), contentType: "application/pdf" },
      ],
    });
  });

  it("quotes only mail that was let in and not flagged", async () => {
    const quoted = async (membership: Record<string, unknown> | null) => {
      await mount(membership);
      await open(reply);
      await type(field(t.compose.message), "Thanks");
      await submit(reply);
      return rq.calls.at(-1)?.[1];
    };
    expect(await quoted({ verdict: "suspicious" })).toMatchObject({ quote: false });
    expect(await quoted({ verdict: "quarantined", deliveredAt: null })).toMatchObject({
      quote: false,
    });
    expect(await quoted({ verdict: "released" })).toMatchObject({ quote: true });
    expect(await quoted(null)).toMatchObject({ quote: true });
  });

  it("forwards to an address still being typed, and holds one that isn't an address", async () => {
    await mount({});
    await open(forward);
    expect(dialogs()[0]?.textContent).toContain("Acme team");
    // With nobody to send to, Forward asks for someone.
    await submit(forward);
    expect(document.activeElement?.id).toBe("forward-to");
    await type(field("forward-to"), "nobody");
    await submit(forward);
    expect(dialogs()[0]?.textContent).toContain("nobody isn't an email address.");
    expect(button(forward, dialogs()[0]).disabled).toBe(true);
    expect(rq.calls).toEqual([]);
    await click(button("Remove nobody"));
    await type(field("forward-to"), "Leo@acme.example");
    await submit(forward);
    expect(rq.calls).toEqual([
      [SEND.forward, { id: "e1", to: ["leo@acme.example"], mode: "inline", inboxId: "i1" }],
    ]);
    expect(dialogs()).toHaveLength(0);
  });

  it("takes the same addresses where no inbox suggests any", async () => {
    await mount(null);
    await open(forward);
    await submit(forward);
    expect(document.activeElement?.id).toBe("forward-to");
    await type(field("forward-to"), "Leo Weber <leo@acme.example>;ana@acme.example");
    await submit(forward);
    expect(rq.calls).toEqual([
      [SEND.forward, { id: "e1", to: ["leo@acme.example", "ana@acme.example"], mode: "inline" }],
    ]);
  });
});
