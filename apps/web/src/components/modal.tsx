"use client";

import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { FOCUSABLE, isTopModal } from "@/lib/keyboard";
import { refusedAsReadOnly } from "@/lib/read-only";
import { useScrollLock } from "@/lib/use-scroll-lock";
import { DotParts } from "./dot-parts";

function CloseGlyph({ onClose }: { onClose: () => void }) {
  const t = useTranslations("common");
  return (
    <button
      type="button"
      className="ms-modal-close"
      onClick={onClose}
      aria-label={t("close")}
      style={{
        background: "none",
        border: 0,
        padding: 0,
        cursor: "pointer",
        color: "var(--ms-muted)",
        fontSize: 15,
        lineHeight: 1,
      }}
    >
      ✕
    </button>
  );
}

export function Modal({
  open,
  onClose,
  onConfirm,
  title,
  size,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /**
   * The dialog's primary action, fired on ⌘↵ / Ctrl↵ — the one confirm
   * shortcut every dialog shares (plain Enter only works while focus is in
   * a form field, and the modal itself holds focus on open). Callers must
   * guard it exactly like the primary button (pending/invalid → no-op).
   */
  onConfirm?: () => void;
  title?: string;
  /** "full" fills the viewport but for a margin (the plan ladder); "wide" is the 760px chart dialog. */
  size?: "full" | "wide";
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // Focus runs on open ONLY: with onClose in its deps, an unstable arrow
  // from a call site would re-run this every render and steal focus from
  // whatever the user is typing into.
  useEffect(() => {
    if (open) ref.current?.focus();
  }, [open]);
  useScrollLock(open);

  const handlers = useRef({ onClose, onConfirm });
  handlers.current = { onClose, onConfirm };
  // One listener for as long as the dialog is open, reading the handlers
  // through a ref: open dialogs then hear a key in the order they opened, so a
  // lower one still finds the upper one there and leaves the key to it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopModal(ref.current)) return;
      const { onClose, onConfirm } = handlers.current;
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        if (onConfirm) {
          event.preventDefault();
          // The dialog owns ⌘↵. A page shortcut on window would run next and
          // find no dialog, since React commits the close in between.
          event.stopPropagation();
          // The one confirm path no button carries, so nothing a read-only
          // view dims can stop it.
          if (!refusedAsReadOnly()) onConfirm();
        }
        return;
      }
      if (event.key !== "Tab" || !ref.current) return;
      const focusable = ref.current.querySelectorAll<HTMLElement>(FOCUSABLE);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open) return null;

  // Portaled to <body>: a modal opened from inside a stacking context (e.g.
  // the sidebar) must still paint above every sibling of that context.
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: overlay click-to-dismiss; Esc handles keyboard
    <div
      className="ms-modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={
          size === "full"
            ? "ms-modal ms-modal-full"
            : size === "wide"
              ? "ms-modal ms-modal-wide"
              : "ms-modal"
        }
        role="dialog"
        aria-modal="true"
        ref={ref}
        tabIndex={-1}
      >
        {title ? (
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 12,
            }}
          >
            <h2>
              <DotParts text={title} />
            </h2>
            <CloseGlyph onClose={onClose} />
          </div>
        ) : null}
        {children}
      </div>
    </div>,
    document.body,
  );
}
