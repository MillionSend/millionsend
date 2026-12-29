// @vitest-environment jsdom

import { act, createElement, Fragment, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailyEditorCompact } from "@/components/maily-editor";
import { formatDayTime } from "@/lib/format";
import { localInputValue } from "@/lib/send-later";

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
const KNOWN = ["ana@northwind.example", "ops@northwind.example"];
// What the send mutation was given; it answers sent at once, unless told
// otherwise. `reset` hears which mutation the dialog forgot.
const send = vi.hoisted(() => ({
  calls: vi.fn(),
  reset: vi.fn(),
  kind: "sent",
  pending: false,
}));
vi.mock("@tanstack/react-query", () => {
  const client = { invalidateQueries: () => {} };
  return {
    useQuery: (options: { path: string }) => ({
      data: options.path === "inboxes.addresses.queryOptions" ? KNOWN : undefined,
    }),
    useMutation: (options: {
      path: string;
      onSuccess: (result: { kind: string }, variables: unknown) => void;
    }) => ({
      mutate: (variables: unknown) => {
        send.calls(variables);
        options.onSuccess({ kind: send.kind }, variables);
      },
      reset: () => send.reset(options.path),
      isPending: options.path === "inboxes.send.mutationOptions" && send.pending,
      error: null,
    }),
    useQueryClient: () => client,
  };
});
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
        defaultValue: p.value.html,
        autoFocus: p.compact.autoFocus,
        disabled: p.compact.disabled,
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

const { SendDialog } = await import("@/app/(dashboard)/inboxes/[id]/send-dialog");
const { AddressField } = await import("@/app/(dashboard)/inboxes/address-field");
const { ChipMultiSelect } = await import("@/components/chip-multi-select");
const { ConfirmDialogHost } = await import("@/components/confirm-dialog");
const { ToastHost } = await import("@/components/toast");

const DRAFT_KEY = "ms-draft:inbox-send:i1";
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  send.calls.mockReset();
  send.reset.mockReset();
  send.kind = "sent";
  send.pending = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const $ = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T & Element>(selector) as T;
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const chips = (id = "to") =>
  $$(".ms-field")
    .find((field) => field.querySelector(`#${id}`))
    ?.querySelectorAll(".ms-chip > span");
const chipTexts = (id?: string) => [...(chips(id) ?? [])].map((chip) => chip.textContent);
const button = (name: string) =>
  $$("button").find(
    (el) => el.textContent?.trim().startsWith(name) || el.getAttribute("aria-label") === name,
  ) as HTMLButtonElement;
const dialogs = () => $$('[role="dialog"]').length;

/** Types into a controlled field the way React hears it, focused as a person's would be. */
async function type(field: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => field.focus());
  await act(async () => {
    setter?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
}
/** The press moves focus first, unless the button keeps it where it was; then the click lands. */
async function click(target: HTMLElement) {
  await act(async () => {
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    if (target.dispatchEvent(down)) target.focus();
  });
  await act(async () => target.click());
}
async function paste(field: HTMLInputElement, text: string) {
  const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
    clipboardData: { getData: () => text },
  });
  await act(async () => field.focus());
  await act(async () => {
    field.dispatchEvent(event);
  });
  return event;
}

describe("an address field", () => {
  function Host() {
    const [to, setTo] = useState<string[]>([]);
    return createElement(
      "div",
      null,
      createElement(AddressField, {
        id: "to",
        name: "to",
        inboxId: "i1",
        value: to,
        onChange: setTo,
      }),
      createElement("button", { type: "button" }, "elsewhere"),
    );
  }
  async function mount() {
    await act(async () => root.render(createElement(Host)));
    return $<HTMLInputElement>("#to");
  }

  it("adds a typed address on Enter, Tab, comma, semicolon or space", async () => {
    const field = await mount();
    for (const [i, key] of ["Enter", "Tab", ",", ";", " "].entries()) {
      await type(field, `Leo${i}@acme.example`);
      const event = await press(key);
      // Tab still moves on; the others type nothing.
      expect(event.defaultPrevented).toBe(key !== "Tab");
      expect(field.value).toBe("");
    }
    expect(chipTexts()).toEqual([0, 1, 2, 3, 4].map((i) => `leo${i}@acme.example`));
  });

  it("picks the suggestion for a fragment, never over a whole address", async () => {
    const field = await mount();
    await type(field, "ops");
    await press("Enter");
    // Closed after a pick, so a second Enter adds nobody.
    await press("Enter");
    expect(chipTexts()).toEqual(["ops@northwind.example"]);

    // Whole already, and the start of a longer known one.
    await type(field, "ana@northwind.ex");
    expect($$('[role="option"]').map((el) => el.textContent)).toEqual(["ana@northwind.example"]);
    expect($(".ms-menu-item.active")).toBeNull();
    // A pointer resting where the list opened chooses nothing either.
    await act(async () => {
      $('[role="option"]').dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await press("Enter");
    expect(chipTexts()).toEqual(["ops@northwind.example", "ana@northwind.ex"]);

    // The arrows do.
    await type(field, "ana@northwind.ex");
    await press("ArrowDown");
    await press("Enter");
    expect(chipTexts()?.at(-1)).toBe("ana@northwind.example");
    // What is in the field is not suggested again.
    await type(field, "northwind");
    expect($('[role="option"]')).toBeNull();
  });

  it("lets a name be typed before its address", async () => {
    const field = await mount();
    await type(field, "Ana");
    expect((await press(" ")).defaultPrevented).toBe(false);
    await type(field, "Ana Souza <ana@acme.example>");
    await press("Enter");
    expect(chipTexts()).toEqual(["ana@acme.example"]);
  });

  it("makes a chip per address of a pasted list, and leaves one address to be edited", async () => {
    const field = await mount();
    const list = "Leo <leo@acme.example>\nmia@acme.example\nleo@acme.example; nobody";
    expect((await paste(field, list)).defaultPrevented).toBe(true);
    expect(chipTexts()).toEqual(["leo@acme.example", "mia@acme.example", "nobody"]);
    expect($('[role="alert"]').textContent).toBe("nobody isn't an email address.");
    expect((await paste(field, "ana@acme.example")).defaultPrevented).toBe(false);
    expect((await paste(field, "Ana Souza")).defaultPrevented).toBe(false);
  });

  it("keeps what was typed when focus leaves, suggestions open or not", async () => {
    const field = await mount();
    await type(field, "ana");
    expect($('[role="listbox"]')).not.toBeNull();
    await click(button("elsewhere"));
    expect($('[role="listbox"]')).toBeNull();
    expect(chipTexts()).toEqual(["ana"]);
    expect($('[role="alert"]').textContent).toBe("ana isn't an email address.");

    // A click on a suggestion leaves focus in the field, so it adds that alone.
    await type(field, "ops");
    await click($('[role="option"]'));
    expect(document.activeElement).toBe(field);
    expect(chipTexts()).toEqual(["ana", "ops@northwind.example"]);
  });
});

describe("a picker that takes no typed value", () => {
  it("adds nothing on Tab, comma, space or leaving", async () => {
    const onChange = vi.fn();
    await act(async () =>
      root.render(
        createElement(ChipMultiSelect, {
          value: [],
          onChange,
          options: [{ value: "news", label: "Newsletter" }],
          placeholder: "",
          ariaLabel: "Topics",
          removeLabel: (label) => label,
          id: "topics",
        }),
      ),
    );
    const field = $<HTMLInputElement>("#topics");
    await type(field, "new");
    for (const key of ["Tab", ",", " "]) {
      expect((await press(key)).defaultPrevented).toBe(false);
    }
    await act(async () => field.blur());
    expect(onChange).not.toHaveBeenCalled();
    expect(field.value).toBe("new");
    await act(async () => field.focus());
    await press("Enter");
    expect(onChange).toHaveBeenCalledWith(["news"]);
  });
});

describe("a new email", () => {
  const inbox = {
    id: "i1",
    name: "Support",
    from_name: "Acme support",
    email_address: "support@acme.example",
    reply_from: null,
    shared: false,
    signature: "Ana Souza\nAcme support",
  };
  let setOpen: (open: boolean) => void;
  function Host({ shared }: { shared: boolean }) {
    const [open, set] = useState(true);
    setOpen = set;
    const [close] = useState(() => () => set(false));
    return createElement(
      "div",
      null,
      createElement(SendDialog, { open, onClose: close, inbox: { ...inbox, shared } as never }),
      createElement(ConfirmDialogHost),
      createElement(ToastHost),
    );
  }
  const to = () => $<HTMLInputElement>("#send-to");
  const message = () => $<HTMLInputElement>('input[aria-label="Message"]');
  async function mount({ shared = false } = {}) {
    await act(async () => root.render(createElement(Host, { shared })));
  }
  async function write() {
    await type($("#send-subject"), "Your order is ready");
    await type(message(), "Hi there");
  }
  async function reload() {
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount();
  }

  it("sends to an address still typed as Send is clicked, even the only one", async () => {
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await click(button("Send"));
    expect(send.calls).toHaveBeenCalledOnce();
    expect(send.calls.mock.calls[0]?.[0]).toMatchObject({
      to: ["leo@acme.example"],
      cc: [],
      bcc: [],
      subject: "Your order is ready",
      text: "Hi there",
    });
    expect(dialogs()).toBe(0);

    await act(async () => setOpen(true));
    expect(chipTexts("send-to")).toEqual([]);
    await write();
    await type(to(), "leo@acme.example");
    await press(",");
    await type(to(), "ops@northwind.example");
    await press("Enter", { metaKey: true });
    expect(send.calls.mock.calls[1]?.[0]).toMatchObject({
      to: ["leo@acme.example", "ops@northwind.example"],
    });
  });

  it("sends its files, with nothing to edit while they are read", async () => {
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await press(",");
    const read = FileReader.prototype.readAsDataURL;
    let finish = () => {};
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (
      this: FileReader,
      file,
    ) {
      finish = () => read.call(this, file);
    });
    picked.files = [new File(["%PDF"], "invoice.pdf", { type: "application/pdf" })];
    await click(button("Attach files"));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("invoice.pdf");
    await click(button("Send"));
    expect(send.calls).not.toHaveBeenCalled();
    for (const field of [to(), $<HTMLInputElement>("#send-subject"), message()]) {
      expect(field.disabled).toBe(true);
    }
    expect(button("Remove invoice.pdf").disabled).toBe(true);
    await act(async () => finish());
    await vi.waitFor(() => expect(send.calls).toHaveBeenCalledOnce());
    expect(send.calls.mock.calls[0]?.[0]).toMatchObject({
      attachments: [
        { filename: "invoice.pdf", content: btoa("%PDF"), contentType: "application/pdf" },
      ],
    });
  });

  it("never sends to a suggestion nobody chose, or to what is no address", async () => {
    await mount();
    await write();
    await click(button("Send"));
    // No recipient at all: Send leads to the field that lacks one.
    expect(document.activeElement).toBe(to());
    await press("Enter", { ctrlKey: true });
    await type(to(), "ops");
    await press("Enter", { ctrlKey: true });
    expect(send.calls).not.toHaveBeenCalled();
    expect($('[role="alert"]').textContent).toBe("ops isn't an email address.");
    expect(button("Send").disabled).toBe(true);
    await click(button("Remove ops"));
    expect(document.activeElement).toBe(to());
    expect(button("Send").disabled).toBe(false);
  });

  it("opens Cc and Bcc with focus in Cc, and sends to both", async () => {
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await click(button("Cc / Bcc"));
    expect(button("Cc / Bcc")).toBeUndefined();
    expect(document.activeElement).toBe($("#send-cc"));
    await type($("#send-cc"), "mia@acme.example");
    await type($("#send-bcc"), "ana@acme.example");
    await click(button("Send"));
    expect(send.calls.mock.calls[0]?.[0]).toMatchObject({
      to: ["leo@acme.example"],
      cc: ["mia@acme.example"],
      bcc: ["ana@acme.example"],
    });
  });

  it("keeps an address still typed as Esc closes the dialog", async () => {
    await mount();
    await type(to(), "leo@acme.example");
    // The first Esc is the suggestion list's.
    await press("Escape");
    expect(dialogs()).toBe(1);
    await press("Escape");
    expect(dialogs()).toBe(0);
    await act(async () => setOpen(true));
    expect(chipTexts("send-to")).toEqual(["leo@acme.example"]);
  });

  it("shows the inbox's signature, and Send later only off the shared domain", async () => {
    await mount({ shared: true });
    expect($('[role="dialog"]').textContent).toContain("SignatureAna Souza\nAcme support");
    expect(button("Send later")).toBeUndefined();
  });

  it("schedules a morning from the clock's menu, its tooltip out of the way", async () => {
    await mount();
    await write();
    expect(button("Send later").disabled).toBe(true);
    await type(to(), "leo@acme.example");
    await press("Enter");
    await act(async () => button("Send later").focus());
    expect($('[role="tooltip"]').textContent).toBe("Send later");
    await click(button("Send later"));
    expect($('[role="tooltip"]')).toBeNull();
    const item = $('[role="menuitem"]');
    await click(item);
    const [{ scheduledAt }] = send.calls.mock.lastCall as [{ scheduledAt: Date }];
    expect([scheduledAt.getHours(), scheduledAt.getMinutes()]).toEqual([8, 0]);
    expect(item.textContent).toBe(`Tomorrow morning${formatDayTime(scheduledAt, "en")}`);
    expect($(".ms-toast").textContent).toContain(
      `Scheduled for ${formatDayTime(scheduledAt, "en")}.`,
    );
  });

  it("offers the mornings ahead of now, and never sends at one that passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 9, 6, 23) });
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await press("Enter");
    vi.setSystemTime(new Date(2026, 9, 7, 9));
    await click(button("Send later"));
    const item = $('[role="menuitem"]');
    expect(item.textContent).toContain(formatDayTime(new Date(2026, 9, 8, 8), "en"));
    // The menu too can stay open past it.
    vi.setSystemTime(new Date(2026, 9, 8, 9));
    await click(item);
    expect(send.calls).not.toHaveBeenCalled();
    expect(dialogs()).toBe(2);
    expect($('[role="alert"]').textContent).toBe("Pick a time in the future.");
  });

  it("closes on a send under way without forgetting it", async () => {
    const SEND = "inboxes.send.mutationOptions";
    send.pending = true;
    await mount();
    await press("Escape");
    expect(dialogs()).toBe(0);
    expect(send.reset).not.toHaveBeenCalledWith(SEND);
    send.pending = false;
    await act(async () => setOpen(true));
    await press("Escape");
    expect(send.reset).toHaveBeenCalledWith(SEND);
  });

  it("schedules a time of one's own, whose dialog keeps Esc and ⌘↵ from the email's", async () => {
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await press("Enter");
    const pickTime = async () => {
      await click(button("Send later"));
      await click($$('[role="menuitem"]').at(-1) as HTMLElement);
      expect(dialogs()).toBe(2);
      return $<HTMLInputElement>('input[type="datetime-local"]');
    };
    await pickTime();
    await press("Escape");
    expect(dialogs()).toBe(1);
    expect(document.activeElement).toBe(button("Send later"));

    const field = await pickTime();
    const problem = () => document.getElementById(`${field.id}-problem`)?.textContent;
    await type(field, "2020-01-01T08:00");
    expect(problem()).toBe("Pick a time in the future.");
    await press("Enter", { metaKey: true });
    await type(field, localInputValue(new Date(Date.now() + 31 * 86_400_000)));
    expect(problem()).toBe("Pick a time within the next 30 days.");
    await click(button("Schedule"));
    expect(send.calls).not.toHaveBeenCalled();

    const at = localInputValue(new Date(Date.now() + 2 * 86_400_000));
    await type(field, at);
    expect(problem()).toBe("");
    await press("Enter", { metaKey: true });
    // Once, and scheduled: the email's own dialog did not send it too.
    expect(send.calls).toHaveBeenCalledOnce();
    expect(send.calls.mock.calls[0]?.[0]).toMatchObject({ scheduledAt: new Date(at) });
    expect(dialogs()).toBe(0);
  });

  it("offers an unsent email after a reload, and forgets it once sent", async () => {
    await mount();
    await write();
    await type(to(), "leo@acme.example");
    await click(button("Cc / Bcc"));
    await type($("#send-cc"), "mia@acme.example");
    await press("Enter");
    await reload();
    expect($<HTMLInputElement>("#send-subject").value).toBe("");
    await click(button("Restore"));
    expect($<HTMLInputElement>("#send-subject").value).toBe("Your order is ready");
    expect(chipTexts("send-to")).toEqual(["leo@acme.example"]);
    expect(chipTexts("send-cc")).toEqual(["mia@acme.example"]);
    expect(message().value).toBe("Hi there");
    // The banner is gone, and focus with it unless it moves on.
    expect(document.activeElement).toBe(message());
    await click(button("Send"));
    expect(send.calls).toHaveBeenCalledOnce();
    await reload();
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(button("Restore")).toBeUndefined();
  });

  it("discards an old draft without sending the email over it", async () => {
    await mount();
    await type($("#send-subject"), "An older one");
    await reload();
    await write();
    await type(to(), "leo@acme.example");
    await press("Enter");
    await click(button("Discard"));
    expect(dialogs()).toBe(2);
    await press("Enter", { metaKey: true });
    expect(dialogs()).toBe(1);
    expect(send.calls).not.toHaveBeenCalled();
    expect(button("Restore")).toBeUndefined();
    expect(document.activeElement).toBe(message());
    expect(message().value).toBe("Hi there");
  });

  it("still offers an unanswered draft after another email goes out", async () => {
    await mount();
    await type($("#send-subject"), "An older one");
    await reload();
    await write();
    await type(to(), "leo@acme.example");
    await click(button("Send"));
    expect(send.calls).toHaveBeenCalledOnce();
    await act(async () => setOpen(true));
    await click(button("Restore"));
    expect($<HTMLInputElement>("#send-subject").value).toBe("An older one");
  });
});
