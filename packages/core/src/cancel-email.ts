import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";

/**
 * Stops a scheduled email that has not gone out; false when it already did,
 * or was never scheduled. Atomic and guarded like the send handler's claim
 * (not yet sendable AND sent_at IS NULL): a cancel racing the send loses
 * cleanly, since whichever update commits first, the other's WHERE no longer
 * matches. A scheduled email parked over quota sits in queued_quota until
 * the nightly drain, so both pre-send states are cancelable. Requiring
 * scheduled_at excludes immediate sends, which Resend cannot cancel.
 * `inboxIds` stops all that those inboxes still have waiting.
 */
export async function cancelScheduledEmail(
  db: Db,
  p: { teamId: string } & ({ emailId: string } | { inboxIds: string[] }),
): Promise<boolean> {
  const e = schema.emails;
  const rows = await db
    .update(e)
    .set({ latestStatus: "canceled" })
    .where(
      and(
        "emailId" in p ? eq(e.id, p.emailId) : inArray(e.inboxId, p.inboxIds),
        eq(e.teamId, p.teamId),
        inArray(e.latestStatus, ["queued", "queued_quota"]),
        isNull(e.sentAt),
        isNotNull(e.scheduledAt),
      ),
    )
    .returning({ id: e.id });
  return rows.length > 0;
}
