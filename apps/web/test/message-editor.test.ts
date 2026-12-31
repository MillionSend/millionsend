// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const en = {
  "block-editor": (await import("../messages/en/block-editor.json")).default,
  "merge-fields": (await import("../messages/en/merge-fields.json")).default,
};
vi.mock("next-intl", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next-intl")>();
  // One translator per namespace, as the real hook keeps it across renders.
  const made: Record<string, unknown> = {};
  return {
    ...actual,
    useTranslations: (namespace: keyof typeof en) => {
      made[namespace] ??= actual.createTranslator({ locale: "en", messages: en, namespace });
      return made[namespace];
    },
  };
});

// Maily's own menus can't load outside a browser build, so its editor is the
// text alone, with what our frame and toolbar around it ask of it.
vi.mock("@maily-to/core", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    Editor: ({ onCreate }: { onCreate: (editor: unknown) => void }) => {
      const dom = useRef<HTMLDivElement>(null);
      const created = useRef(onCreate);
      useEffect(() => {
        const can = { toggleBulletList: () => true, toggleOrderedList: () => true };
        created.current({
          view: { dom: dom.current },
          state: { selection: { empty: true } },
          isActive: () => false,
          can: () => can,
          getJSON: () => ({}),
          getHTML: () => "",
          setEditable: () => {},
          on: () => {},
        });
      }, []);
      return createElement("div", {
        ref: dom,
        tabIndex: 0,
        contentEditable: true,
        suppressContentEditableWarning: true,
      });
    },
  };
});

const { MailyEditor } = await import("@/components/maily-editor");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const $ = <T extends Element = HTMLElement>(selector: string) =>
  container.querySelector<T & Element>(selector) as T;
const text = () => $('[contenteditable="true"]');
const paperclip = () => $<HTMLButtonElement>('button[aria-label="Attach files"]');
/** A list whose buttons each take their file off, as the composers' does. */
function Host({ disabled = false, attach = true }) {
  const [files, setFiles] = useState<string[]>([]);
  return createElement(MailyEditor, {
    value: { document: null, html: "<p>Hello</p>" },
    onChange: () => {},
    mergeFields: [],
    compact: {
      placeholder: "",
      ariaLabel: "Message",
      onSubmit: () => {},
      disabled,
      ...(attach
        ? { onAttach: (more: File[]) => setFiles([...files, ...more.map((file) => file.name)]) }
        : {}),
      footer: files.map((name) =>
        createElement(
          "button",
          { key: name, type: "button", onClick: () => setFiles(files.filter((f) => f !== name)) },
          name,
        ),
      ),
    },
  });
}
const mount = (props: Parameters<typeof Host>[0] = {}) =>
  act(async () => root.render(createElement(Host, props)));
const inFrame = () => [...container.querySelectorAll<HTMLElement>(".ms-maily-surface button")];

describe("the files of a message", () => {
  it("are picked with the toolbar's paperclip, listed in the frame, and leave the caret there", async () => {
    await mount();
    const input = $<HTMLInputElement>('.ms-maily-toolbar [type="file"]');
    const opened = vi.spyOn(input, "click").mockImplementation(() => {});
    await act(async () => paperclip().click());
    expect(opened).toHaveBeenCalledOnce();
    // Nothing to toggle, so nothing to announce as pressed or not.
    expect(paperclip().hasAttribute("aria-pressed")).toBe(false);
    const files = ["a.pdf", "b.pdf", "c.pdf"].map((name) => new File(["x"], name));
    Object.defineProperty(input, "files", { configurable: true, value: files });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(inFrame().map((el) => el.textContent)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);

    // Clicked, a button there never takes focus from the text.
    const [first, second] = inFrame() as [HTMLElement, HTMLElement];
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    first.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    // Pressed from the keyboard, it goes with its file, and focus goes to the text.
    second.focus();
    await act(async () => second.click());
    expect(inFrame().map((el) => el.textContent)).toEqual(["a.pdf", "c.pdf"]);
    expect(document.activeElement).toBe(text());
  });

  it("can't be picked while it goes out, nor where none are taken", async () => {
    await mount({ disabled: true });
    expect(paperclip().disabled).toBe(true);
    await mount({ attach: false });
    expect(paperclip()).toBeNull();
  });
});
