import { describe, expect, it, vi } from "vitest";
import { renderEmailDocument } from "@/lib/email-render";
import { renderTeamDocument } from "@/server/email-content";
import { renderInThread } from "@/server/email-renderer";

vi.mock("@/server/locale", () => ({ activeLocale: async () => "en" }));

const htmlBlock = (html: string) => ({
  type: "htmlCodeBlock",
  content: [{ type: "text", text: html }],
});
const ORDINARY = {
  type: "doc",
  content: [
    htmlBlock("<style>.sale{color:red}</style><p class='sale'>Everything is 20% off</p>"),
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Hi " },
        { type: "variable", attrs: { id: "FIRST_NAME", fallback: "there" } },
      ],
    },
  ],
};
const rules = Array.from({ length: 10_000 }, (_, i) => `.c${i}{color:red}`).join("");
const SLOW = {
  type: "doc",
  content: [htmlBlock(`<style>${rules}</style>${"<p>x</p>".repeat(10_000)}`)],
};

describe("rendering an editor document on its own thread", () => {
  it("gives what the same render gives in process", async () => {
    const rendered = await renderInThread(ORDINARY);
    expect(rendered).toEqual(await renderEmailDocument(ORDINARY));
    expect(rendered.html).toContain("Everything is 20% off");
    expect(rendered.text).toContain("{{{FIRST_NAME|there}}}");
  });

  it("refuses a document that takes too long, holding up nothing meanwhile and leaving the next render whole", async () => {
    const expected = await renderEmailDocument(ORDINARY);
    let longestGap = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longestGap = Math.max(longestGap, performance.now() - last);
      last = performance.now();
    }, 20);
    const slow = renderTeamDocument("team-a", SLOW);
    const next = renderTeamDocument("team-b", ORDINARY);
    await expect(slow).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "This email takes too long to render. Shorten or simplify its HTML blocks.",
    });
    expect(await next).toEqual(expected);
    clearInterval(beat);
    expect(longestGap).toBeLessThan(2_000);
  });

  it("refuses what no thread can take, leaving no timer behind to end a later render", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(
        renderInThread({ type: "doc", content: [], when: () => undefined }),
      ).rejects.toThrow(/could not be cloned/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect((await renderInThread(ORDINARY)).html).toContain("Everything is 20% off");
  });

  it("puts one of a team's documents ahead of another team's, however many it sent", async () => {
    const order: string[] = [];
    const sent = ["a1", "a2", "a3"].map((name) =>
      renderTeamDocument("team-c", ORDINARY).then(() => order.push(name)),
    );
    sent.push(renderTeamDocument("team-d", ORDINARY).then(() => order.push("d")));
    await Promise.all(sent);
    expect(order.indexOf("d")).toBeLessThanOrEqual(1);
  });
});
