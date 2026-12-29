/** How far ahead a send may wait, as the server's personalInput (server/inboxes.ts) allows. */
const LATER_MAX_MS = 30 * 86_400_000;

/** 8:00 local time, `days` calendar days ahead, so a clock change in between moves nothing. */
function morningIn(now: Date, days: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 8);
}

/** The mornings Send later offers; no Monday when that is tomorrow already. */
export function laterMornings(now: Date): { tomorrow: Date; monday: Date | null } {
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return {
    tomorrow: morningIn(now, 1),
    monday: toMonday === 1 ? null : morningIn(now, toMonday),
  };
}

/** Why a send can't wait until `at`, as its key under compose; null when it can. */
export function laterProblem(at: Date, now: Date): "pastTime" | "tooFar" | null {
  const wait = at.getTime() - now.getTime();
  if (wait <= 0) return "pastTime";
  return wait > LATER_MAX_MS ? "tooFar" : null;
}

/** The latest time laterProblem accepts. */
export function latestLater(now: Date): Date {
  return new Date(now.getTime() + LATER_MAX_MS);
}

/** An instant as a datetime-local input holds it: local time, to the minute. */
export function localInputValue(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
