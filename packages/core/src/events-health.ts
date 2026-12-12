import { CLOUDFLARE_REGION, defaultSendingRegion } from "@millionsend/config";
import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, count, eq, gte, isNotNull, lte, notLike, sql } from "drizzle-orm";

const WINDOW_MS = 2 * 60 * 60 * 1000;
/** A send this fresh may not have a delivery or bounce back yet; it is not judged. */
const SEND_LAG_MS = 10 * 60 * 1000;

export interface SesEventsHealth {
  /** idle = no sends old enough to judge; unhealthy = sends went out but nothing came back from SES. */
  status: "healthy" | "unhealthy" | "idle";
  sentInWindow: number;
  lastSesEventAt: Date | null;
}

/**
 * The event rows SES sent: they carry an SNS message id. Cloudflare's carry
 * their own key in the same column, always `cf:…` (@millionsend/cloudflare).
 */
export const sesOriginated = () =>
  and(isNotNull(schema.emailEvents.snsMessageId), notLike(schema.emailEvents.snsMessageId, "cf:%"));

/**
 * Whether SES events are reaching the instance. Only mail that went through
 * SES and events SES sent are read, so "sends old enough for a delivery
 * or bounce to have come back, and none did" means the pipeline is broken —
 * no SNS subscription, one pending confirmation, or an SQS queue nobody reads.
 * Env vars being set says nothing about that; the dashboard would otherwise
 * sit at "Sent" forever.
 */
export async function sesEventsHealth(db: Db, now = new Date()): Promise<SesEventsHealth> {
  const windowStart = new Date(now.getTime() - WINDOW_MS);
  const judgeBefore = new Date(now.getTime() - SEND_LAG_MS);
  const [sent] = await db
    .select({ n: count() })
    .from(schema.emails)
    .leftJoin(schema.domains, eq(schema.domains.id, schema.emails.domainId))
    .where(
      and(
        gte(schema.emails.sentAt, windowStart),
        lte(schema.emails.sentAt, judgeBefore),
        // Mail with no domain row took the default route.
        sql`coalesce(${schema.domains.region}, ${defaultSendingRegion()}) <> ${CLOUDFLARE_REGION}`,
      ),
    );
  // Two bounded reads instead of one aggregate over every SES event ever
  // stored: the windowed count walks an index range, the newest event is a
  // backward index scan.
  const [inWindow] = await db
    .select({ n: count() })
    .from(schema.emailEvents)
    .where(and(sesOriginated(), gte(schema.emailEvents.createdAt, windowStart)));
  const [latest] = await db
    .select({ last: sql<string | null>`max(${schema.emailEvents.createdAt})` })
    .from(schema.emailEvents)
    .where(sesOriginated());
  const sentInWindow = sent?.n ?? 0;
  const lastSesEventAt = latest?.last ? new Date(latest.last) : null;
  const status = sentInWindow === 0 ? "idle" : (inWindow?.n ?? 0) > 0 ? "healthy" : "unhealthy";
  return { status, sentInWindow, lastSesEventAt };
}
