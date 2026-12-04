import { findInstanceOperator, parseAuditActor, SILENT_SUSPENSIONS } from "@millionsend/core";
import { schema } from "@millionsend/db";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import { z } from "zod";
import { beforeCursor, createdAtCursorField, cursorSchema, paginate } from "../keyset";
import { router, teamProcedure } from "../trpc";

/**
 * Trust & safety flags and the content monitor's actions are the operator's
 * record: the team's own trail never lists them, whatever team_id their rows
 * were written with. A monitor pause reads to the team as "pending review"
 * on its banner, never as a verdict.
 */
const OPERATOR_ONLY_ACTIONS = [
  "console.flag_opened",
  "console.flag_cleared",
  "console.flag_reopened",
  "monitor.broadcasts_paused",
  "monitor.broadcasts_resumed",
  "monitor.override_set",
  "monitor.override_cleared",
  "monitor.vouched",
  "monitor.vouch_revoked",
  "monitor.limit_bypassed",
  "monitor.limit_bypass_revoked",
  "monitor.bounce_pause_rate_set",
];

/**
 * An operator's why, kept from the team where it was never written for it:
 * the note on a silent suspension says what was seen, and the team must not
 * learn from it what got it caught; a broadcast pause's reason and note
 * reach the owner only in the mail that carried them; a pause lift's
 * reference and note are the operator's record of the review.
 */
function teamVisibleData(
  action: string,
  data: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (action === "team.suspended" && SILENT_SUSPENSIONS.includes(String(data?.reason))) {
    return { ...data, note: null };
  }
  if (action === "team.broadcasts_paused" && data?.notified !== true) {
    return { ...data, reason: null, note: null };
  }
  if (action === "team.sending_pause_lifted") return { ...data, reference: null, note: null };
  return data;
}

/**
 * Read-only, and never a member feed: the trail is a forensic record. A
 * support view reads it too — it is metadata, and answering "when did this
 * change" is what support is for; the view's own rows are the instance's,
 * never the team's.
 */
export const auditRouter = router({
  list: teamProcedure
    .input(
      z.object({
        cursor: cursorSchema.optional(),
        limit: z.number().int().min(1).max(50).default(25),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (ctx.role === "member") throw new TRPCError({ code: "FORBIDDEN" });
      const t = schema.auditLog;
      const rows = await ctx.db
        .select({
          id: t.id,
          actorId: t.actorId,
          action: t.action,
          target: t.target,
          data: t.data,
          createdAt: t.createdAt,
          cursorCreatedAt: createdAtCursorField(t),
        })
        .from(t)
        .where(
          and(
            eq(t.teamId, ctx.teamId),
            notInArray(t.action, OPERATOR_ONLY_ACTIONS),
            input.cursor ? beforeCursor(t, input.cursor) : undefined,
          ),
        )
        .orderBy(desc(t.createdAt), desc(t.id))
        .limit(input.limit + 1);
      const page = paginate(rows, input.limit);

      // Resolve user actors to a name in one query; a deleted user keeps its id.
      const actors = page.items.map((row) => parseAuditActor(row.actorId));
      const userIds = [...new Set(actors.flatMap((a) => (a.kind === "user" ? [a.id] : [])))];
      const users =
        userIds.length > 0
          ? await ctx.db
              .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
              .from(schema.user)
              .where(inArray(schema.user.id, userIds))
          : [];
      const byId = new Map(users.map((u) => [u.id, u]));
      // The instance operator is the platform to a team, never a person it
      // could name or write to. Only what it did there as a member, from its
      // join on, carries its name: an invitation accepted later must not name
      // it on the console actions that came before.
      const operator = await findInstanceOperator(ctx.db);
      const m = schema.teamMembers;
      const [operatorMembership] = operator
        ? await ctx.db
            .select({ joinedAt: m.createdAt })
            .from(m)
            .where(and(eq(m.teamId, ctx.teamId), eq(m.userId, operator.id)))
        : [];

      return {
        nextCursor: page.nextCursor,
        items: page.items.map(({ actorId: _actorId, ...row }, i) => {
          const actor = actors[i] ?? { kind: "system" as const };
          const user = actor.kind === "user" ? byId.get(actor.id) : undefined;
          const byOperator =
            actor.kind === "user" &&
            actor.id === operator?.id &&
            !(operatorMembership && row.createdAt >= operatorMembership.joinedAt);
          return {
            ...row,
            data: teamVisibleData(row.action, row.data),
            actor: byOperator
              ? { kind: "operator" as const }
              : { ...actor, ...(user ? { name: user.name, email: user.email } : {}) },
          };
        }),
      };
    }),
});
