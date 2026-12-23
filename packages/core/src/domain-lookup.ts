import type { Db } from "@millionsend/db";
import { schema } from "@millionsend/db";
import { and, count, eq, inArray, ne, or, sql } from "drizzle-orm";
import { liveInbox } from "./inboxes/limits.js";
import { SHARED_ROLE_LOCAL_PARTS } from "./inboxes/shared-domain.js";
import { parentDomain } from "./org-domain.js";

const d = schema.domains;

/** A row whose names one label down go through it: receiving_subdomains counts only while receiving is on. */
export const takesSubdomains = and(eq(d.receivingEnabled, true), eq(d.receivingSubdomains, true));

/** The names among `names` that have a domains row of their own, in any team and any status. */
export async function namesWithOwnRow(db: Db, names: readonly string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const rows = await db
    .select({ name: d.name })
    .from(d)
    .where(inArray(d.name, [...names]));
  return new Set(rows.map((row) => row.name));
}

/**
 * The team's domains row mail from `name` goes out on: the row of that exact
 * name, else its direct parent's while that one takes its subdomains. Any
 * exact row wins, another team's included, so a parent never speaks for a
 * name someone registered on its own. The caller checks `status`.
 */
export async function findSenderDomain(
  db: Db,
  teamId: string,
  name: string,
): Promise<{
  id: string;
  name: string;
  status: (typeof schema.domainStatusEnum.enumValues)[number];
  region: string;
  receivingEnabled: boolean;
  mailFromSubdomain: string;
  trackingSubdomain: string | null;
} | null> {
  const parent = parentDomain(name);
  const rows = await db
    .select({
      id: d.id,
      name: d.name,
      status: d.status,
      region: d.region,
      receivingEnabled: d.receivingEnabled,
      mailFromSubdomain: d.mailFromSubdomain,
      trackingSubdomain: d.trackingSubdomain,
    })
    .from(d)
    .where(
      and(
        eq(d.teamId, teamId),
        parent ? or(eq(d.name, name), and(eq(d.name, parent), takesSubdomains)) : eq(d.name, name),
      ),
    );
  const exact = rows.find((row) => row.name === name);
  if (exact) return exact;
  const [up] = rows;
  return up && !(await namesWithOwnRow(db, [name])).has(name) ? up : null;
}

/**
 * Whether a team may not add `name` because another one holds it: a row of
 * that name, or a parent with receiving_subdomains on. An exact row wins over
 * the parent, verified or not, so without the second half anyone could stop a
 * live inbox by adding its subdomain. The switch alone counts here: a parent
 * that turned receiving off for a while keeps its names.
 */
export async function isNameHeldByAnotherTeam(
  db: Db,
  p: { teamId: string; name: string },
): Promise<boolean> {
  const parent = parentDomain(p.name);
  const [held] = await db
    .select({ id: d.id })
    .from(d)
    .where(
      and(
        ne(d.teamId, p.teamId),
        parent
          ? or(eq(d.name, p.name), and(eq(d.name, parent), eq(d.receivingSubdomains, true)))
          : eq(d.name, p.name),
      ),
    )
    .limit(1);
  return held !== undefined;
}

/**
 * `address` as its parent domain's own when it is a role address
 * (SHARED_ROLE_LOCAL_PARTS, any case but never by its +tag) at one of
 * `parent`'s subdomains; null for any other address.
 */
export function roleAddressAtParent(address: string, parent: string): string | null {
  const local = address.slice(0, address.lastIndexOf("@")).toLowerCase();
  return (SHARED_ROLE_LOCAL_PARTS as readonly string[]).includes(local)
    ? `${local}@${parent}`
    : null;
}

/** How many live inboxes have their address on a subdomain of this domain. */
export async function countSubdomainInboxes(
  db: Db,
  domain: { id: string; name: string },
  now: Date = new Date(),
): Promise<number> {
  const i = schema.inboxes;
  const [row] = await db
    .select({ n: count() })
    .from(i)
    .where(
      and(
        eq(i.domainId, domain.id),
        sql`split_part(${i.emailAddress}, '@', 2) <> ${domain.name}`,
        liveInbox(now),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Why `name` can't stop going through its parent, or null: the team's live
 * inboxes at exactly that name would stop receiving. A domains row of its own
 * does that (it wins, and starts unverified), and so does a tracking CNAME,
 * where the wildcard MX no longer answers.
 */
export async function liveInboxesRefusal(
  db: Db,
  p: { teamId: string; name: string },
  now: Date = new Date(),
): Promise<string | null> {
  const i = schema.inboxes;
  const [row] = await db
    .select({ n: count() })
    .from(i)
    .where(
      and(
        eq(i.teamId, p.teamId),
        sql`split_part(${i.emailAddress}, '@', 2) = ${p.name}`,
        liveInbox(now),
      ),
    );
  const n = row?.n ?? 0;
  if (n === 0) return null;
  return n === 1
    ? `An inbox lives at ${p.name} and would stop receiving: delete it first`
    : `${n} inboxes live at ${p.name} and would stop receiving: delete them first`;
}

/**
 * Why receiving_subdomains can't go to `enabled`, or null. On needs the
 * domain verified and receiving (`receiving`: as the same request leaves it);
 * off is refused while inboxes live on its subdomains, since they would stop
 * sending and receiving at once.
 */
export async function subdomainsSwitchRefusal(
  db: Db,
  p: {
    domain: { id: string; name: string; status: string; receivingSubdomains: boolean };
    enabled: boolean;
    receiving: boolean;
    now?: Date;
  },
): Promise<{ reason: "not_receiving" } | { reason: "live_inboxes"; count: number } | null> {
  if (p.enabled === p.domain.receivingSubdomains) return null;
  if (p.enabled) {
    return p.receiving && p.domain.status === "verified" ? null : { reason: "not_receiving" };
  }
  const live = await countSubdomainInboxes(db, p.domain, p.now);
  return live > 0 ? { reason: "live_inboxes", count: live } : null;
}
