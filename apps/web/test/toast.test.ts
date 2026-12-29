// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ToastHost, toast } from "@/components/toast";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps a toast while its action has the focus, and lets the one after it go", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const button = () => container.querySelector("button");
  await act(async () => root.render(createElement(ToastHost)));
  await act(async () =>
    toast("Moved.", "success", { label: "Undo", onSelect: () => toast("Moved back.") }),
  );
  await wait(7_000);
  await act(async () => button()?.focus());
  await wait(60_000);
  expect(button()).not.toBeNull();
  await act(async () => button()?.blur());
  await wait(7_000);
  await act(async () => button()?.focus());
  await act(async () => button()?.click());
  expect(container.textContent).toContain("Moved back.");
  await wait(4_000);
  expect(container.textContent).toBe("");
  await act(async () => root.unmount());
  container.remove();
});
