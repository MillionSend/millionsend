/** What the All received list knows about a message's verdicts. */
export interface ReceivedVerdicts {
  spamVerdict: "pass" | "gray" | "fail" | null;
  virusVerdict: "pass" | "fail" | "processing_failed" | null;
  /** Some inbox it reached is still screening it. */
  pending: boolean;
  /** Some inbox holds it in quarantine. */
  quarantined: boolean;
  /** Some inbox let it in as suspicious. */
  suspicious: boolean;
  attachmentCount: number;
}

export type ReceivedState =
  | "virus"
  | "quarantined"
  | "screening"
  | "spam"
  | "suspicious"
  | "unscanned"
  | "not_scanned"
  | "clean";

/**
 * The one state a received email's row leads with, the most urgent first.
 * unscanned is a configured scanner that failed on this message;
 * not_scanned, attachments that arrived with no scanner configured. Mail
 * without attachments and no scanner reads as clean: the badge would sit on
 * every row and say nothing.
 */
export function receivedState(row: ReceivedVerdicts): ReceivedState {
  if (row.virusVerdict === "fail") return "virus";
  if (row.quarantined) return "quarantined";
  if (row.pending) return "screening";
  if (row.spamVerdict === "fail") return "spam";
  if (row.suspicious) return "suspicious";
  if (row.virusVerdict === "processing_failed") return "unscanned";
  if (row.virusVerdict === null && row.attachmentCount > 0) return "not_scanned";
  return "clean";
}

/** Tile and badge tone per state: danger for what is held or harmful, warn for what to doubt. */
export const RECEIVED_STATE_TONE: Record<ReceivedState, "danger" | "warn" | "neutral"> = {
  virus: "danger",
  quarantined: "danger",
  screening: "neutral",
  spam: "warn",
  suspicious: "warn",
  unscanned: "neutral",
  not_scanned: "neutral",
  clean: "neutral",
};
