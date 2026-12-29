"use client";

import { useEffect, useState } from "react";

type Tone = "success" | "info" | "warn" | "danger" | "neutral";

interface ToastRequest {
  id: number;
  message: string;
  tone: Tone;
  action?: ToastAction | undefined;
}

/** What the notice offers to do about what it says, such as Undo. */
interface ToastAction {
  label: string;
  onSelect: () => void;
}

/* Imperative bridge like confirm-dialog.tsx: callable from event handlers
   without threading context. The host renders whichever toast is showing. */
let listener: ((request: ToastRequest) => void) | null = null;
let nextId = 1;

/** A transient bottom-center notice; falls back to nothing when no host is mounted. */
export function toast(message: string, tone: Tone = "success", action?: ToastAction): void {
  listener?.({ id: nextId++, message, tone, action });
}

const TOAST_MS = 3_200;
/** With an action, long enough to read it and reach it. */
const ACTION_TOAST_MS = 8_000;
const ICON: Record<Tone, string> = {
  success: "✓",
  info: "i",
  warn: "!",
  danger: "✕",
  neutral: "·",
};

export function ToastHost() {
  const [current, setCurrent] = useState<ToastRequest | null>(null);
  /** The toast whose action the pointer or the focus is on: it stays. */
  const [held, setHeld] = useState<number>();
  useEffect(() => {
    listener = setCurrent;
    return () => {
      listener = null;
    };
  }, []);
  useEffect(() => {
    if (!current || held === current.id) return;
    const timer = setTimeout(() => setCurrent(null), current.action ? ACTION_TOAST_MS : TOAST_MS);
    return () => clearTimeout(timer);
  }, [current, held]);
  if (!current) return null;
  const { action } = current;
  const hold = action && (() => setHeld(current.id));
  const release = () => setHeld(undefined);
  return (
    <div className="ms-toast-host">
      <div
        role="status"
        className={`ms-toast ms-toast-${current.tone}`}
        onPointerEnter={hold}
        onPointerLeave={release}
        onFocus={hold}
        onBlur={release}
      >
        <span className="ms-toast-icon" aria-hidden="true">
          {ICON[current.tone]}
        </span>
        <span>{current.message}</span>
        {action ? (
          <button
            type="button"
            className="ms-btn ms-btn-sm ms-btn-ghost"
            onClick={() => {
              setCurrent(null);
              action.onSelect();
            }}
          >
            {action.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}
