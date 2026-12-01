/**
 * Transactional sends a team may enqueue per minute at the transactional
 * priority. Past it the rest of that minute's mail queues at the bulk
 * priority, so one team pushing a campaign through the email API waits
 * behind other teams' fresh mail instead of in front of it. A fifth of a
 * 14/s SES account; one-time codes and receipts rarely come close.
 */
export const FLOOD_SENDS_PER_MINUTE = 300;

const WINDOW_MS = 60_000;
const PRUNE_AT = 10_000;

// ponytail: per-process fixed one-minute window; N API replicas each allow
// the full budget. A shared counter (usage_counters_hourly per minute) if
// self-hosters run many replicas.
const windows = new Map<string, { start: number; n: number }>();

/** Counts `count` sends for the team and says whether the team is past its per-minute share. */
export function noteTransactionalSends(teamId: string, count = 1, now = Date.now()): boolean {
  let w = windows.get(teamId);
  if (!w || now - w.start >= WINDOW_MS) {
    if (windows.size >= PRUNE_AT) {
      for (const [id, old] of windows) if (now - old.start >= WINDOW_MS) windows.delete(id);
    }
    w = { start: now, n: 0 };
    windows.set(teamId, w);
  }
  w.n += count;
  return w.n > FLOOD_SENDS_PER_MINUTE;
}
