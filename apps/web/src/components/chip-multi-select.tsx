"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { badAddresses } from "@/lib/email-input";
import { useAnchoredPanel } from "./anchored-panel";
import { useDismiss } from "./popover-menu";

/** The suggestion list's own height cap, under the viewport gap it gets. */
const LIST_MAX_HEIGHT = 220;

/**
 * Token input: selected options render as removable chips inside one
 * input-styled frame, and typing filters the remaining options into an
 * .ms-menu suggestion list. Enter/click adds, Backspace on an empty input
 * removes the last chip. Controlled: `value` is the selected option values.
 * With `onCreate` it also takes typed values: a list of addresses.
 *
 * The list is portaled to <body> and fixed under the frame: inside a dialog
 * (a scroll container) an in-flow panel would be clipped at the dialog's edge.
 */
export function ChipMultiSelect({
  value,
  onChange,
  options,
  placeholder,
  ariaLabel,
  removeLabel,
  disabled = false,
  id,
  onCreate,
}: {
  value: string[];
  onChange: (value: string[]) => void;
  options: { value: string; label: string }[];
  placeholder: string;
  ariaLabel: string;
  /** aria-label for a chip's remove button, given the chip's label. */
  removeLabel: (label: string) => string;
  disabled?: boolean;
  /** Forwarded to the text input so an ms-field <label htmlFor> can target it. */
  id?: string;
  /**
   * Takes typed values: onCreate(typed text) gives the one or several to
   * store. Enter, Tab, comma and semicolon add the highlighted suggestion,
   * else what was typed; so does a space once that is a whole address, since
   * a name may hold one. A whole address highlights nothing, so it is never
   * swapped for a suggestion. Leaving the field adds what was typed as it is,
   * and a pasted list of addresses goes in at once. A value outside options
   * shows as itself, and the placeholder stays after the first chip, since it
   * says how to add one.
   */
  onCreate?: (text: string) => string | string[];
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dismissRefs = useMemo(() => [rootRef, menuRef], []);
  const listboxId = useId();

  const chips = value.flatMap((v) => {
    const option = options.find((o) => o.value === v);
    return option ? [option] : onCreate ? [{ value: v, label: v }] : [];
  });

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((o) => !value.includes(o.value) && o.label.toLowerCase().includes(q));
  }, [options, value, query]);

  useDismiss(dismissRefs, open, () => setOpen(false));

  function add(optionValue: string) {
    onChange([...value, optionValue]);
    setQuery("");
    setActiveIndex(0);
    // A second Enter must not add the next suggestion as a recipient unasked.
    if (onCreate) setOpen(false);
    inputRef.current?.focus();
  }

  function remove(optionValue: string) {
    onChange(value.filter((v) => v !== optionValue));
  }

  /** The values `text` stands for, none without onCreate. */
  function created(text: string): string[] {
    return onCreate && text.trim() ? [onCreate(text.trim())].flat() : [];
  }

  function isWholeAddress(text: string): boolean {
    const values = created(text);
    return values.length > 0 && badAddresses(values).length === 0;
  }

  /** Adds what was typed, less what is already chosen; either way the field empties. */
  function createTyped(text = query) {
    if (!onCreate || !text.trim()) return;
    const next = [...new Set([...value, ...created(text)])];
    if (next.length > value.length) onChange(next);
    setQuery("");
    setActiveIndex(0);
    setOpen(false);
  }

  // A dialog closing on Esc takes the field with no blur: what was typed is kept then too.
  const createTypedRef = useRef(createTyped);
  createTypedRef.current = createTyped;
  useEffect(() => () => createTypedRef.current(), []);

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    const pick = open ? suggestions[activeIndex] : undefined;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setOpen(true);
        setActiveIndex((i) => Math.min(suggestions.length - 1, i + 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((i) => Math.max(0, i - 1));
        break;
      case "Enter": {
        // Never let Enter submit the surrounding form from inside the token input.
        event.preventDefault();
        // ⌘↵ sends the form around the field: no recipient joins that nobody chose.
        const sends = onCreate !== undefined && (event.metaKey || event.ctrlKey);
        if (pick && !sends) add(pick.value);
        else createTyped();
        break;
      }
      case "Tab":
      case ",":
      case ";":
        if (!onCreate) break;
        if (event.key !== "Tab") event.preventDefault();
        if (query.trim() === "") break;
        if (pick) add(pick.value);
        else createTyped();
        break;
      case " ":
        if (!isWholeAddress(query)) break;
        event.preventDefault();
        createTyped();
        break;
      case "Escape":
        if (open) {
          // Do not let a parent modal's Escape handler also fire.
          event.stopPropagation();
          setOpen(false);
        }
        break;
      case "Backspace": {
        const last = value[value.length - 1];
        if (query === "" && last !== undefined) remove(last);
        break;
      }
      default:
        break;
    }
  }

  const showMenu = open && suggestions.length > 0 && !disabled;
  const activeId = showMenu && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined;
  const panelStyle = useAnchoredPanel(showMenu ? rootRef.current : null, menuRef, {
    maxHeight: LIST_MAX_HEIGHT,
    onAnchorHidden: () => setOpen(false),
  });

  return (
    <div ref={rootRef}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: click just forwards focus to the input inside */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard users focus the inner input directly; the click only forwards focus */}
      <div
        className="ms-input ms-chip-input"
        onClick={() => inputRef.current?.focus()}
        style={{
          height: "auto",
          minHeight: 30,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          padding: "4px 8px",
          cursor: disabled ? "default" : "text",
          opacity: disabled ? 0.4 : 1,
        }}
      >
        {chips.map((chip) => (
          <span key={chip.value} className="ms-chip">
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {chip.label}
            </span>
            <button
              type="button"
              aria-label={removeLabel(chip.label)}
              disabled={disabled}
              onClick={() => remove(chip.value)}
            >
              ✕
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          {...(id !== undefined ? { id } : {})}
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={showMenu}
          aria-haspopup="listbox"
          aria-controls={listboxId}
          {...(activeId !== undefined ? { "aria-activedescendant": activeId } : {})}
          disabled={disabled}
          value={query}
          placeholder={chips.length === 0 || onCreate ? placeholder : ""}
          {...(onCreate ? { autoComplete: "off", spellCheck: false } : {})}
          onFocus={() => setOpen(true)}
          // Leaving the field keeps what was typed, so a save or a send never drops
          // it unseen: the blur renders before the click that caused it lands.
          onBlur={() => {
            if (!onCreate) return;
            createTyped();
            setOpen(false);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(isWholeAddress(event.target.value) ? -1 : 0);
            setOpen(true);
          }}
          onPaste={(event) => {
            const input = event.currentTarget;
            const text =
              input.value.slice(0, input.selectionStart ?? undefined) +
              event.clipboardData.getData("text") +
              input.value.slice(input.selectionEnd ?? input.value.length);
            const values = created(text);
            // One address stays text, still to be edited; so does a plain name.
            if (values.length < 2 || badAddresses(values).length === values.length) return;
            // Taken over from the browser, which joins a list's lines into one.
            event.preventDefault();
            createTyped(text);
          }}
          onKeyDown={onKeyDown}
          style={{
            flex: 1,
            minWidth: 80,
            border: 0,
            outline: "none",
            background: "none",
            color: "var(--ms-bone)",
            font: "400 var(--ms-fs-ui) var(--ms-font-sans)",
            // After font, whose shorthand resets it: the 20px compact chip's row.
            lineHeight: "20px",
            padding: 0,
            textOverflow: "ellipsis",
          }}
        />
      </div>
      {showMenu
        ? createPortal(
            <div
              ref={menuRef}
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              className="ms-menu"
              style={{ ...panelStyle, overflowY: "auto", zIndex: "var(--ms-z-menu)" }}
              // Keeps focus in the field: a blur would add the half-typed text first.
              onMouseDown={(event) => event.preventDefault()}
            >
              {suggestions.map((option, index) => (
                <button
                  key={option.value}
                  id={`${listboxId}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={false}
                  tabIndex={-1}
                  className={index === activeIndex ? "ms-menu-item active" : "ms-menu-item"}
                  // Under a resting pointer the list opens on some row: Enter must
                  // not add that one as a recipient, so only the arrows choose there.
                  onMouseEnter={() => {
                    if (!onCreate) setActiveIndex(index);
                  }}
                  onClick={() => add(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
