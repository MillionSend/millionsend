import { cancelTeamSubscription } from "@millionsend/billing";
import {
  CloudflareNotConfiguredError,
  createCloudflareClient,
  removeSendingDomainFor,
} from "@millionsend/cloudflare";
import {
  accountEmailFrom,
  cloudflareCredentials,
  disposableEmailsBlocked,
  env,
  invitesPerTeamPerDay,
  isCloudDeployment,
  isCloudflareRegion,
  notificationsEmailFrom,
  receivingEnabled,
} from "@millionsend/config";
import {
  accountLocale,
  createFixedWindowLimiter,
  DAY_MS,
  fillTemplate,
  flagImitatedBrand,
  getMonitorSettingsRow,
  INVITE_EMAILS_PER_HOUR,
  INVITE_MAX_SENDS,
  INVITE_RESEND_COOLDOWN_MS,
  INVITE_TTL_MS,
  isMailPreferenceKey,
  loadMonitorState,
  MAIL_LOCALES,
  MAIL_PREFERENCE_KEYS,
  type MailPreferenceKey,
  monitorTier,
  QUOTA_COLUMNS,
  type QuotaTeamRow,
  RECEIVED_PER_BILLED_EMAIL,
  readDailyUsage,
  readPeriodUsage,
  receivingRule,
  releaseSharedSubdomain,
  resolveMonitorSettings,
  SHARED_LABEL_MAX,
  SystemMailRefused,
  secondsUntil,
  sharedSlug,
  signInviteToken,
  teamMonitorRow,
  teamQuota,
  utcDay,
  verifyInviteToken,
} from "@millionsend/core";
import { type Db, schema } from "@millionsend/db";
import {
  createSesv2Client,
  deleteDomainIdentity,
  deleteTenant,
  disassociateIdentity,
  SES_REGIONS,
} from "@millionsend/ses";
import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  isNull,
  lt,
  min,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { isUniqueViolation } from "@/lib/db-errors";
import { isHexColor } from "@/lib/hex-color";
import { isHttpUrl } from "@/lib/http-url";
import enSettings from "../../../messages/en/settings.json";
import ptBRSettings from "../../../messages/pt-BR/settings.json";
import { recordAudit } from "../audit";
import { resolveBaseUrl } from "../auth";
import { requireAuthSecret } from "../auth-secret";
import { getStripe } from "../billing";
import { disposableAddressTest } from "../disposable-email";
import { settleTeamSubdomain } from "../inboxes";
import { activeLocale } from "../locale";
import { poweredByLocked } from "../powered-by";
import { RetryAfter } from "../retry-after";
import { smtpRelayOffered } from "../smtp";
import { deletePublicObject, keyFromPublicUrl, uploadsEnabled } from "../storage";
import { assertTeamNotSuspended } from "../suspension-lock";
import {
  buildInvitationEmail,
  defaultSystemMailDeps,
  type SystemMailDeps,
  systemMailReachable,
} from "../system-mail";
import { teamNameSchema } from "../team-name";
import { protectedProcedure, publicProcedure, router, teamProcedure } from "../trpc";

/** Managing members is an owner/admin concern; plain members are read-only. */
function assertCanManageMembers(role: string): void {
  if (role !== "owner" && role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
}

/**
 * External side effects of deleting a team, injectable so tests can observe
 * them without AWS/Stripe. The Stripe cancel runs before the rows go (it
 * reads the team's subscription id); SES and storage cleanup are best-effort
 * after commit.
 */
export interface TeamDeletionDeps {
  cancelSubscription(db: Db, teamId: string): Promise<void>;
  /**
   * Removes the domain's sending identity: the SES identity (`tenant` set =
   * associated with the team's SES tenant, detached first), or on
   * Cloudflare's lane its sending entry.
   */
  deleteSesIdentity(domain: {
    name: string;
    region: string;
    tenant?: string | undefined;
    cloudflareZoneId?: string | null | undefined;
    cloudflareSubdomainId?: string | null | undefined;
  }): Promise<void>;
  /** Drops the team's SES tenant in one region; a tenant already gone is fine. */
  deleteSesTenant(params: { tenantName: string; region: string }): Promise<void>;
  deleteLogo(logoUrl: string): Promise<void>;
}

// Identities live in the domain's region, which may differ from AWS_REGION.
const sesClientFor = (region: string) =>
  createSesv2Client({
    region,
    ...(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }
      : {}),
  });

const defaultTeamDeletionDeps: TeamDeletionDeps = {
  cancelSubscription: (db, teamId) => cancelTeamSubscription({ stripe: getStripe(), db }, teamId),
  deleteSesIdentity: async ({ name, region, tenant, cloudflareZoneId, cloudflareSubdomainId }) => {
    if (isCloudflareRegion(region)) {
      const credentials = cloudflareCredentials();
      if (!credentials) throw new CloudflareNotConfiguredError();
      await removeSendingDomainFor(createCloudflareClient(credentials), {
        cloudflareZoneId: cloudflareZoneId ?? null,
        cloudflareSubdomainId: cloudflareSubdomainId ?? null,
      });
      return;
    }
    const client = sesClientFor(region);
    if (tenant) await disassociateIdentity(client, { tenantName: tenant, region, identity: name });
    await deleteDomainIdentity(client, { domain: name });
  },
  deleteSesTenant: ({ tenantName, region }) => deleteTenant(sesClientFor(region), { tenantName }),
  deleteLogo: async (logoUrl) => {
    const key = keyFromPublicUrl(logoUrl);
    if (key) await deletePublicObject(key);
  },
};

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Drops the OAuth grants (and the tokens behind them) bound to a team — for
 * one user when given, else for everyone. All-teams grants are left alone:
 * the auth layer re-checks membership on every token refresh.
 */
async function revokeTeamGrants(tx: Tx, teamId: string, userId?: string): Promise<void> {
  const scope = (
    table:
      | typeof schema.oauthAccessToken
      | typeof schema.oauthRefreshToken
      | typeof schema.oauthConsent,
  ) => and(eq(table.referenceId, teamId), userId ? eq(table.userId, userId) : undefined);
  await tx.delete(schema.oauthAccessToken).where(scope(schema.oauthAccessToken));
  await tx.delete(schema.oauthRefreshToken).where(scope(schema.oauthRefreshToken));
  await tx.delete(schema.oauthConsent).where(scope(schema.oauthConsent));
}

async function findMembership(db: Db | Tx, teamId: string, userId: string) {
  const [row] = await db
    .select({ id: schema.teamMembers.id, role: schema.teamMembers.role })
    .from(schema.teamMembers)
    .where(and(eq(schema.teamMembers.teamId, teamId), eq(schema.teamMembers.userId, userId)));
  return row ?? null;
}

/** A team must always keep an owner, or nobody could manage or delete it. */
async function assertAnotherOwner(db: Db | Tx, teamId: string, userId: string): Promise<void> {
  const [row] = await db
    .select({ n: count() })
    .from(schema.teamMembers)
    .where(
      and(
        eq(schema.teamMembers.teamId, teamId),
        eq(schema.teamMembers.role, "owner"),
        ne(schema.teamMembers.userId, userId),
      ),
    );
  if (!row || row.n === 0) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The team needs an owner." });
  }
}

async function removeMembership(db: Db, teamId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(schema.teamMembers)
      .where(and(eq(schema.teamMembers.teamId, teamId), eq(schema.teamMembers.userId, userId)));
    await revokeTeamGrants(tx, teamId, userId);
  });
}

function inviteAcceptUrl(inviteId: string): string {
  return `${resolveBaseUrl(env.APP_BASE_URL)}/invite/${signInviteToken(inviteId, requireAuthSecret())}`;
}

/** `h***@example.com`: enough for the invitee to recognise, useless to anyone else. */
function maskEmail(email: string): string {
  const at = email.indexOf("@");
  return at <= 0 ? "***" : `${email[0]}***${email.slice(at)}`;
}

/** Invite emails need the default route's reach and a system sender; without both the link is the only credential. */
function inviteEmailsEnabled(): boolean {
  return systemMailReachable() && Boolean(notificationsEmailFrom());
}

// Invite spam guard shared by create and resend, keyed by team.
const inviteEmailsLimited = createFixedWindowLimiter(INVITE_EMAILS_PER_HOUR, 3_600_000);

const INVITE_REFUSALS = {
  en: enSettings.invitations.refused,
  "pt-BR": ptBRSettings.invitations.refused,
} as const;

/** An invitation refused in the dashboard's language; the dialogs show the message as is. */
async function inviteRefusal(
  code: TRPCError["code"],
  reason: keyof typeof enSettings.invitations.refused,
  values: Record<string, string> = {},
  retryAfterSec?: number,
): Promise<TRPCError> {
  return new TRPCError({
    code,
    message: fillTemplate(INVITE_REFUSALS[await activeLocale()][reason], values),
    ...(retryAfterSec !== undefined ? { cause: new RetryAfter(retryAfterSec) } : {}),
  });
}

/**
 * Invitations a team, or one member across all their teams, started in the
 * last day, whatever became of them, and the seconds until the oldest of
 * them leaves the day and frees a place. A revoke and the team's deletion
 * take the row along, but its member.invited audit row stays; a row whose
 * audit row is not written yet (its email is still going out) counts itself.
 */
async function invitesInLastDay(
  tx: Tx,
  by: { teamId: string } | { userId: string },
): Promise<{ n: number; retryAfterSec: number }> {
  const since = new Date(Date.now() - DAY_MS);
  const a = schema.auditLog;
  const i = schema.teamInvitations;
  const invited = and(eq(a.action, "member.invited"), gt(a.createdAt, since));
  const [audited] = await tx
    .select({ n: count(), oldest: min(a.createdAt) })
    .from(a)
    .where(
      and(invited, "teamId" in by ? eq(a.teamId, by.teamId) : eq(a.actorId, `user:${by.userId}`)),
    );
  const [unaudited] = await tx
    .select({ n: count(), oldest: min(i.createdAt) })
    .from(i)
    .where(
      and(
        "teamId" in by ? eq(i.teamId, by.teamId) : eq(i.invitedByUserId, by.userId),
        gt(i.createdAt, since),
        notExists(
          tx
            .select({ id: a.id })
            .from(a)
            .where(and(invited, eq(a.target, sql`'invitation:' || ${i.id}`))),
        ),
      ),
    );
  const oldest = Math.min(
    audited?.oldest?.getTime() ?? Date.now(),
    unaudited?.oldest?.getTime() ?? Date.now(),
  );
  return {
    n: (audited?.n ?? 0) + (unaudited?.n ?? 0),
    retryAfterSec: secondsUntil(oldest + DAY_MS),
  };
}

/**
 * Hostname a self-hoster points their app's SMTP client at: an explicit
 * override, else the deployment's own APP_BASE_URL host (the relay runs
 * inside the same deployment), else localhost for the quickstart.
 */
function smtpPublicHost(): string {
  if (env.SMTP_PUBLIC_HOST) return env.SMTP_PUBLIC_HOST;
  return new URL(resolveBaseUrl(env.APP_BASE_URL)).hostname;
}

/** Literal shown in the SMTP tab's password field — never a real secret. */
const SMTP_PASSWORD_PLACEHOLDER = "YOUR_API_KEY";

// Trimmed empty strings clear the field. Kept nullable so the client can send
// null explicitly and the get/update round-trip is symmetric.
const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === "" ? null : v))
    .nullable();

// http(s) only: the value becomes a Location header after unsubscribe, so a
// javascript:/data: URL must never be storable.
const nullableHttpUrl = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .refine((v) => v === null || isHttpUrl(v), { message: "must be an http(s) URL" });

// Strict 6-digit hex only: these values land in inline styles on the public
// unsubscribe page, so this validation is a security boundary (a db CHECK
// enforces the same shape as defense in depth).
const nullableHexColor = z
  .string()
  .trim()
  .transform((v) => (v === "" ? null : v))
  .nullable()
  .refine((v) => v === null || isHexColor(v), { message: "must be a #rrggbb hex color" });

export function createSettingsRouter(
  deps: TeamDeletionDeps = defaultTeamDeletionDeps,
  mail: SystemMailDeps = defaultSystemMailDeps,
) {
  /**
   * Awaited, unlike the password reset: `emailed` and the per-invite send
   * counters are shown to the operator, so they must reflect a send SES
   * accepted. A failure is logged and reported as false — the dialog still
   * shows the link, and nothing is charged against the invite.
   */
  async function emailInvite(
    ctx: { db: Db; teamId: string; session: { user: { id: string } } },
    invite: { id: string; email: string; role: "member" | "admin" },
  ): Promise<boolean> {
    const [team] = await ctx.db
      .select({ name: schema.teams.name })
      .from(schema.teams)
      .where(eq(schema.teams.id, ctx.teamId));
    const [inviter] = await ctx.db
      .select({ email: schema.user.email, verified: schema.user.emailVerified })
      .from(schema.user)
      .where(eq(schema.user.id, ctx.session.user.id));
    const now = new Date();
    const { settings } = resolveMonitorSettings(
      await getMonitorSettingsRow(ctx.db),
      env as unknown as Record<string, unknown>,
    );
    const tier = monitorTier(
      await loadMonitorState(ctx.db, await teamMonitorRow(ctx.db, ctx.teamId), now),
      settings,
      now,
    );
    const message = buildInvitationEmail({
      to: invite.email,
      inviterEmail: inviter?.verified ? inviter.email : null,
      teamName: tier === "new" ? null : (team?.name ?? null),
      role: invite.role,
      url: inviteAcceptUrl(invite.id),
      expiresInDays: Math.round(INVITE_TTL_MS / DAY_MS),
      locale: await accountLocale(ctx.db, accountEmailFrom(), invite.email, await activeLocale()),
    });
    try {
      await mail.send(message);
      return true;
    } catch (error) {
      // A suppressed invitee (bounced or complained on the instance's own
      // mail) reads as sent: `emailed: false` would tell any team admin that
      // an arbitrary address is suppressed in the instance's system team.
      if (error instanceof SystemMailRefused && error.reason === "all_suppressed") {
        console.warn(`Invitation email withheld: recipient suppressed (invite ${invite.id})`);
        return true;
      }
      console.error("Invitation email failed to send", error);
      return false;
    }
  }

  return router({
    team: router({
      get: teamProcedure.query(async ({ ctx }) => {
        const [team] = await ctx.db
          .select({
            name: schema.teams.name,
            slug: schema.teams.slug,
            plan: schema.teams.plan,
            logoUrl: schema.teams.logoUrl,
          })
          .from(schema.teams)
          .where(eq(schema.teams.id, ctx.teamId));
        if (!team) throw new TRPCError({ code: "NOT_FOUND" });
        const logoUploadsEnabled = uploadsEnabled();
        return {
          ...team,
          // Storage off ⇒ stored URLs may be dead; the UI falls back to the tile.
          logoUrl: logoUploadsEnabled ? team.logoUrl : null,
          logoUploadsEnabled,
        };
      }),

      rename: teamProcedure
        .input(z.object({ name: teamNameSchema }))
        .mutation(async ({ ctx, input }) => {
          if (ctx.role === "member") throw new TRPCError({ code: "FORBIDDEN" });
          const old = await ctx.db.transaction(async (tx) => {
            const [team] = await tx
              .select({ name: schema.teams.name })
              .from(schema.teams)
              .where(eq(schema.teams.id, ctx.teamId))
              .for("update");
            // Saving the name it already has is no rename: an operator's clear of
            // its brand flag stands.
            if (!team || team.name === input.name) return null;
            await tx
              .update(schema.teams)
              .set({ name: input.name })
              .where(eq(schema.teams.id, ctx.teamId));
            return team.name;
          });
          if (old !== null) {
            await flagImitatedBrand(ctx.db, ctx.teamId, input.name);
            // A rename to the same slug (Acme to ACME) would only redraw a suffixed
            // or random label, spending a review.
            if (sharedSlug(old, SHARED_LABEL_MAX) !== sharedSlug(input.name, SHARED_LABEL_MAX)) {
              await settleTeamSubdomain(ctx.db, ctx.teamId);
            }
          }
          return { name: input.name };
        }),

      /**
       * Owner-only, irreversible. Every team-scoped table cascades from the
       * team row; broadcasts and API keys are removed first because their
       * RESTRICT links to segments/topics/domains would otherwise block the
       * cascade. External cleanup (SES identities, logo object) runs after
       * commit and never fails the deletion — an orphaned identity is harmless.
       */
      delete: teamProcedure.mutation(async ({ ctx }) => {
        if (ctx.role !== "owner") throw new TRPCError({ code: "FORBIDDEN" });
        await assertTeamNotSuspended(ctx.db, ctx.teamId, "deleteTeam");
        if (env.IS_CLOUD) await deps.cancelSubscription(ctx.db, ctx.teamId);
        const { domains, logoUrl, name } = await ctx.db.transaction(async (tx) => {
          const [team] = await tx
            .select({ logoUrl: schema.teams.logoUrl, name: schema.teams.name })
            .from(schema.teams)
            .where(eq(schema.teams.id, ctx.teamId));
          if (!team) throw new TRPCError({ code: "NOT_FOUND" });
          const domains = await tx
            .select({
              name: schema.domains.name,
              region: schema.domains.region,
              sesTenantAssociatedAt: schema.domains.sesTenantAssociatedAt,
              cloudflareZoneId: schema.domains.cloudflareZoneId,
              cloudflareSubdomainId: schema.domains.cloudflareSubdomainId,
            })
            .from(schema.domains)
            .where(eq(schema.domains.teamId, ctx.teamId));
          await revokeTeamGrants(tx, ctx.teamId);
          await tx.delete(schema.broadcasts).where(eq(schema.broadcasts.teamId, ctx.teamId));
          await tx.delete(schema.apiKeys).where(eq(schema.apiKeys.teamId, ctx.teamId));
          await releaseSharedSubdomain(tx as unknown as Db, ctx.teamId);
          await tx.delete(schema.teams).where(eq(schema.teams.id, ctx.teamId));
          return { domains, logoUrl: team.logoUrl, name: team.name };
        });
        await Promise.allSettled([
          ...domains.map((domain) =>
            deps.deleteSesIdentity({
              name: domain.name,
              region: domain.region,
              ...(domain.sesTenantAssociatedAt ? { tenant: ctx.teamId } : {}),
              ...(isCloudflareRegion(domain.region)
                ? {
                    cloudflareZoneId: domain.cloudflareZoneId,
                    cloudflareSubdomainId: domain.cloudflareSubdomainId,
                  }
                : {}),
            }),
          ),
          ...(logoUrl ? [deps.deleteLogo(logoUrl)] : []),
        ]);
        // Tenants are regional and outlive the domains that created them (a
        // tenant created before a failed association, or in a region whose
        // last domain was deleted earlier), so try every region; a missing
        // tenant is tolerated.
        await Promise.allSettled(
          SES_REGIONS.map((region) => deps.deleteSesTenant({ tenantName: ctx.teamId, region })),
        );
        await recordAudit(ctx, {
          action: "team.deleted",
          target: { type: "team", id: ctx.teamId },
          metadata: { name },
        });
        return { teamId: ctx.teamId };
      }),
    }),

    members: router({
      list: teamProcedure.query(async ({ ctx }) => {
        const rows = await ctx.db
          .select({
            userId: schema.teamMembers.userId,
            name: schema.user.name,
            email: schema.user.email,
            role: schema.teamMembers.role,
          })
          .from(schema.teamMembers)
          .innerJoin(schema.user, eq(schema.user.id, schema.teamMembers.userId))
          .where(eq(schema.teamMembers.teamId, ctx.teamId))
          .orderBy(asc(schema.teamMembers.createdAt));
        return rows.map((row) => ({ ...row, self: row.userId === ctx.session.user.id }));
      }),

      // Admins manage members and admins; only owners touch the owner role.
      updateRole: teamProcedure
        .input(z.object({ userId: z.string().min(1), role: z.enum(["owner", "admin", "member"]) }))
        .mutation(async ({ ctx, input }) => {
          assertCanManageMembers(ctx.role);
          const target = await findMembership(ctx.db, ctx.teamId, input.userId);
          if (!target) throw new TRPCError({ code: "NOT_FOUND" });
          if ((target.role === "owner" || input.role === "owner") && ctx.role !== "owner") {
            throw new TRPCError({ code: "FORBIDDEN" });
          }
          if (target.role === "owner" && input.role !== "owner") {
            await assertAnotherOwner(ctx.db, ctx.teamId, input.userId);
          }
          await ctx.db
            .update(schema.teamMembers)
            .set({ role: input.role })
            .where(eq(schema.teamMembers.id, target.id));
          await recordAudit(ctx, {
            action: "member.role_changed",
            target: { type: "user", id: input.userId },
            metadata: { from: target.role, to: input.role },
          });
          return { userId: input.userId, role: input.role };
        }),

      remove: teamProcedure
        .input(z.object({ userId: z.string().min(1) }))
        .mutation(async ({ ctx, input }) => {
          assertCanManageMembers(ctx.role);
          if (input.userId === ctx.session.user.id) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Leave the team instead." });
          }
          const target = await findMembership(ctx.db, ctx.teamId, input.userId);
          if (!target) throw new TRPCError({ code: "NOT_FOUND" });
          if (target.role === "owner") {
            if (ctx.role !== "owner") throw new TRPCError({ code: "FORBIDDEN" });
            await assertAnotherOwner(ctx.db, ctx.teamId, input.userId);
          }
          await removeMembership(ctx.db, ctx.teamId, input.userId);
          await recordAudit(ctx, {
            action: "member.removed",
            target: { type: "user", id: input.userId },
            metadata: { role: target.role },
          });
          return { userId: input.userId };
        }),

      leave: teamProcedure.mutation(async ({ ctx }) => {
        if (ctx.role === "owner") await assertAnotherOwner(ctx.db, ctx.teamId, ctx.session.user.id);
        await removeMembership(ctx.db, ctx.teamId, ctx.session.user.id);
        await recordAudit(ctx, {
          action: "member.left",
          target: { type: "user", id: ctx.session.user.id },
          metadata: { role: ctx.role },
        });
        return { teamId: ctx.teamId };
      }),
    }),

    invitations: router({
      // Owner/admin only, like create and revoke. The accept link is handed out
      // once, at create time: a listing that could reproduce every pending
      // bearer link would make one admin session worth every open invite.
      list: teamProcedure.query(async ({ ctx }) => {
        assertCanManageMembers(ctx.role);
        return ctx.db
          .select({
            id: schema.teamInvitations.id,
            email: schema.teamInvitations.email,
            role: schema.teamInvitations.role,
            expiresAt: schema.teamInvitations.expiresAt,
            createdAt: schema.teamInvitations.createdAt,
            lastSentAt: schema.teamInvitations.lastSentAt,
            sendCount: schema.teamInvitations.sendCount,
          })
          .from(schema.teamInvitations)
          .where(
            and(
              eq(schema.teamInvitations.teamId, ctx.teamId),
              isNull(schema.teamInvitations.acceptedAt),
            ),
          )
          .orderBy(desc(schema.teamInvitations.createdAt));
      }),

      create: teamProcedure
        .input(
          z.object({
            email: z.email().trim().toLowerCase(),
            role: z.enum(["member", "admin"]).default("member"),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          assertCanManageMembers(ctx.role);
          await assertTeamNotSuspended(ctx.db, ctx.teamId, "invite");
          if (disposableEmailsBlocked() && (await disposableAddressTest(ctx.db))(input.email)) {
            throw await inviteRefusal("BAD_REQUEST", "disposable");
          }
          const hourlyWait = inviteEmailsLimited(ctx.teamId);
          if (hourlyWait !== null) {
            throw await inviteRefusal("TOO_MANY_REQUESTS", "hourly", {}, hourlyWait);
          }
          try {
            const row = await ctx.db.transaction(async (tx) => {
              // The team's and then the inviter's row lock queue the invites
              // each cap counts, so two at once cannot both pass one. No key
              // update: the team's sends only check the row as a foreign key,
              // and an invite must neither wait for them nor hold them up.
              await tx
                .select({ id: schema.teams.id })
                .from(schema.teams)
                .where(eq(schema.teams.id, ctx.teamId))
                .for("no key update");
              await tx
                .select({ id: schema.user.id })
                .from(schema.user)
                .where(eq(schema.user.id, ctx.session.user.id))
                .for("no key update");
              const cap = invitesPerTeamPerDay();
              const limit = { limit: String(cap) };
              const teamDay = await invitesInLastDay(tx, { teamId: ctx.teamId });
              if (teamDay.n >= cap) {
                throw await inviteRefusal(
                  "TOO_MANY_REQUESTS",
                  "daily",
                  limit,
                  teamDay.retryAfterSec,
                );
              }
              // Per member too: deleting a team and starting another would
              // otherwise hand its whole day back.
              const memberDay = await invitesInLastDay(tx, { userId: ctx.session.user.id });
              if (memberDay.n >= cap) {
                throw await inviteRefusal(
                  "TOO_MANY_REQUESTS",
                  "dailyMember",
                  limit,
                  memberDay.retryAfterSec,
                );
              }
              const [inserted] = await tx
                .insert(schema.teamInvitations)
                .values({
                  teamId: ctx.teamId,
                  email: input.email,
                  role: input.role,
                  invitedByUserId: ctx.session.user.id,
                  expiresAt: new Date(Date.now() + INVITE_TTL_MS),
                })
                .returning({ id: schema.teamInvitations.id });
              return inserted;
            });
            if (!row) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
            const senderConfigured = inviteEmailsEnabled();
            const emailed =
              senderConfigured &&
              (await emailInvite(ctx, { id: row.id, email: input.email, role: input.role }));
            if (emailed) {
              await ctx.db
                .update(schema.teamInvitations)
                .set({ lastSentAt: new Date(), sendCount: 1 })
                .where(eq(schema.teamInvitations.id, row.id));
            }
            await recordAudit(ctx, {
              action: "member.invited",
              target: { type: "invitation", id: row.id },
              metadata: { email: input.email, role: input.role, emailed },
            });
            return {
              id: row.id,
              email: input.email,
              role: input.role,
              acceptUrl: inviteAcceptUrl(row.id),
              emailed,
              // Only a self-host operator can act on a missing sender; on Cloud
              // (and on a refused send anywhere) the dialog just says it could
              // not be sent.
              noSender: !senderConfigured && !isCloudDeployment(),
            };
          } catch (error) {
            if (isUniqueViolation(error)) throw await inviteRefusal("CONFLICT", "duplicate");
            throw error;
          }
        }),

      // Hard delete: a revoked invite should stop resolving entirely, and the
      // partial unique index only guards un-accepted rows, so re-inviting works.
      revoke: teamProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
        assertCanManageMembers(ctx.role);
        const [row] = await ctx.db
          .delete(schema.teamInvitations)
          .where(
            and(
              eq(schema.teamInvitations.id, input.id),
              eq(schema.teamInvitations.teamId, ctx.teamId),
              isNull(schema.teamInvitations.acceptedAt),
            ),
          )
          .returning({ id: schema.teamInvitations.id });
        if (!row) throw new TRPCError({ code: "NOT_FOUND" });
        await recordAudit(ctx, {
          action: "invitation.revoked",
          target: { type: "invitation", id: row.id },
        });
        return { id: row.id };
      }),

      /**
       * Emails the invite again and renews its expiry. Throttled three ways:
       * a per-invite cooldown, a lifetime send cap per invite (past it, revoke
       * and re-invite), and the team's hourly invite-email budget.
       */
      resend: teamProcedure.input(z.object({ id: z.uuid() })).mutation(async ({ ctx, input }) => {
        assertCanManageMembers(ctx.role);
        await assertTeamNotSuspended(ctx.db, ctx.teamId, "invite");
        if (!inviteEmailsEnabled()) throw await inviteRefusal("PRECONDITION_FAILED", "noSender");
        const [invite] = await ctx.db
          .select({
            id: schema.teamInvitations.id,
            email: schema.teamInvitations.email,
            role: schema.teamInvitations.role,
            lastSentAt: schema.teamInvitations.lastSentAt,
            sendCount: schema.teamInvitations.sendCount,
          })
          .from(schema.teamInvitations)
          .where(
            and(
              eq(schema.teamInvitations.id, input.id),
              eq(schema.teamInvitations.teamId, ctx.teamId),
              isNull(schema.teamInvitations.acceptedAt),
            ),
          );
        if (!invite) throw new TRPCError({ code: "NOT_FOUND" });
        if (invite.sendCount >= INVITE_MAX_SENDS) {
          throw await inviteRefusal("TOO_MANY_REQUESTS", "maxSends", {
            max: String(INVITE_MAX_SENDS),
          });
        }
        if (
          invite.lastSentAt &&
          Date.now() - invite.lastSentAt.getTime() < INVITE_RESEND_COOLDOWN_MS
        ) {
          throw await inviteRefusal(
            "TOO_MANY_REQUESTS",
            "cooldown",
            {},
            secondsUntil(invite.lastSentAt.getTime() + INVITE_RESEND_COOLDOWN_MS),
          );
        }
        const hourlyWait = inviteEmailsLimited(ctx.teamId);
        if (hourlyWait !== null) {
          throw await inviteRefusal("TOO_MANY_REQUESTS", "hourly", {}, hourlyWait);
        }
        const now = new Date();
        // The cooldown and the cap live in the same conditional update as the
        // counter bump, so two concurrent resends cannot both pass the pre-read.
        const [renewed] = await ctx.db
          .update(schema.teamInvitations)
          .set({
            expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
            lastSentAt: now,
            sendCount: sql`${schema.teamInvitations.sendCount} + 1`,
          })
          .where(
            and(
              eq(schema.teamInvitations.id, invite.id),
              isNull(schema.teamInvitations.acceptedAt),
              lt(schema.teamInvitations.sendCount, INVITE_MAX_SENDS),
              or(
                isNull(schema.teamInvitations.lastSentAt),
                lt(
                  schema.teamInvitations.lastSentAt,
                  new Date(now.getTime() - INVITE_RESEND_COOLDOWN_MS),
                ),
              ),
            ),
          )
          .returning({ expiresAt: schema.teamInvitations.expiresAt });
        // A concurrent resend just went out, so its cooldown starts about now.
        if (!renewed) {
          throw await inviteRefusal(
            "TOO_MANY_REQUESTS",
            "cooldown",
            {},
            secondsUntil(now.getTime() + INVITE_RESEND_COOLDOWN_MS),
          );
        }
        const emailed = await emailInvite(ctx, {
          id: invite.id,
          email: invite.email,
          role: invite.role === "admin" ? "admin" : "member",
        });
        if (!emailed) {
          // Give the slot back: a send SES refused must not count against the
          // cap or start a cooldown. The renewed expiry is harmless to keep.
          await ctx.db
            .update(schema.teamInvitations)
            .set({ lastSentAt: invite.lastSentAt, sendCount: invite.sendCount })
            .where(eq(schema.teamInvitations.id, invite.id));
          // Not INTERNAL_SERVER_ERROR: the browser never reads a fault's own message.
          throw await inviteRefusal("SERVICE_UNAVAILABLE", "sendFailed");
        }
        await recordAudit(ctx, {
          action: "invitation.resent",
          target: { type: "invitation", id: invite.id },
          metadata: { email: invite.email },
        });
        return { id: invite.id, expiresAt: renewed.expiresAt };
      }),

      /**
       * What the accept page shows before the visitor signs in: who invited
       * them where, and whether the link is still good. The signed token is
       * the credential, so no session is required.
       */
      preview: publicProcedure
        .input(z.object({ token: z.string().min(1) }))
        .query(async ({ ctx, input }) => {
          const inviteId = verifyInviteToken(input.token, requireAuthSecret());
          if (!inviteId)
            throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid invitation." });
          const [row] = await ctx.db
            .select({
              email: schema.teamInvitations.email,
              role: schema.teamInvitations.role,
              expiresAt: schema.teamInvitations.expiresAt,
              acceptedAt: schema.teamInvitations.acceptedAt,
              teamName: schema.teams.name,
              inviterName: schema.user.name,
            })
            .from(schema.teamInvitations)
            .innerJoin(schema.teams, eq(schema.teams.id, schema.teamInvitations.teamId))
            .leftJoin(schema.user, eq(schema.user.id, schema.teamInvitations.invitedByUserId))
            .where(eq(schema.teamInvitations.id, inviteId));
          if (!row) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid invitation." });
          const state = row.acceptedAt
            ? ("accepted" as const)
            : row.expiresAt.getTime() <= Date.now()
              ? ("expired" as const)
              : ("valid" as const);
          // On cloud the address is masked and never prefilled: sign-up needs
          // no verification, so a leaked link plus the plain address would let
          // anyone register as the invitee and take the seat. Self-host keeps
          // the link as the credential by design, so the address shows.
          const cloud = Boolean(env.IS_CLOUD);
          return {
            teamName: row.teamName,
            inviterName: row.inviterName ?? null,
            role: row.role,
            email: cloud ? maskEmail(row.email) : row.email,
            prefillEmail: cloud ? null : row.email,
            expiresAt: row.expiresAt,
            state,
          };
        }),

      /**
       * The authenticated caller joins the invite's team with its role. teamId
       * comes only from the invite row. On cloud the caller's account email must
       * match the invited address, so a forwarded or leaked link is worthless to
       * anyone else. Self-host keeps the signed link as the sole credential:
       * operators routinely invite an address the new user then signs up under
       * verbatim, and there is no email verification to lean on. Single-use is
       * atomic — acceptedAt is stamped in the same conditional update, so a
       * second accept finds nothing to stamp.
       */
      accept: protectedProcedure
        .input(z.object({ token: z.string().min(1) }))
        .mutation(async ({ ctx, input }) => {
          const inviteId = verifyInviteToken(input.token, requireAuthSecret());
          if (!inviteId)
            throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid invitation." });

          if (env.IS_CLOUD) {
            const [invite] = await ctx.db
              .select({ email: schema.teamInvitations.email })
              .from(schema.teamInvitations)
              .where(eq(schema.teamInvitations.id, inviteId));
            if (invite && invite.email.toLowerCase() !== ctx.session.user.email.toLowerCase()) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "This invitation was sent to a different email address.",
              });
            }
          }

          const joined = await ctx.db.transaction(async (tx) => {
            const [claimed] = await tx
              .update(schema.teamInvitations)
              .set({ acceptedAt: new Date() })
              .where(
                and(
                  eq(schema.teamInvitations.id, inviteId),
                  isNull(schema.teamInvitations.acceptedAt),
                  gt(schema.teamInvitations.expiresAt, new Date()),
                ),
              )
              .returning({
                teamId: schema.teamInvitations.teamId,
                role: schema.teamInvitations.role,
              });
            if (!claimed)
              throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid invitation." });
            await assertTeamNotSuspended(tx as unknown as Db, claimed.teamId, "invite");

            await tx
              .insert(schema.teamMembers)
              .values({ teamId: claimed.teamId, userId: ctx.session.user.id, role: claimed.role })
              .onConflictDoNothing({
                target: [schema.teamMembers.teamId, schema.teamMembers.userId],
              });
            return claimed;
          });

          ctx.setActiveTeamCookie?.(joined.teamId);
          await recordAudit(
            { ...ctx, teamId: joined.teamId },
            {
              action: "member.joined",
              target: { type: "user", id: ctx.session.user.id },
              metadata: { role: joined.role, invitationId: inviteId },
            },
          );
          return { teamId: joined.teamId };
        }),
    }),

    smtp: router({
      // Read-only connection facts. The password is deliberately the literal
      // placeholder, never a real key: the SMTP relay authenticates with any
      // ms_ API key, which the operator mints on the API keys screen.
      get: teamProcedure.query(() => {
        // Same gate as the tab and the page: on cloud an unexposed relay has no
        // connection details to hand out, only a hostname that cannot answer.
        if (!smtpRelayOffered()) throw new TRPCError({ code: "NOT_FOUND" });
        return {
          host: smtpPublicHost(),
          // Raw process.env carries no zod default under SKIP_ENV_VALIDATION, so
          // fall back to the relay's default listen port.
          port: Number(env.SMTP_PORT) || 2587,
          user: "millionsend",
          passwordPlaceholder: SMTP_PASSWORD_PLACEHOLDER,
          // Mirrors the relay's AUTH gate (apps/smtp/src/server.ts): AUTH needs
          // STARTTLS (cert+key both set) unless the insecure escape hatch is on.
          // Booleans only — the cert paths never reach the client. Raw process.env
          // for the flag because under SKIP_ENV_VALIDATION the env proxy carries
          // strings, not zod-parsed booleans.
          tlsConfigured: Boolean(env.SMTP_TLS_CERT_PATH && env.SMTP_TLS_KEY_PATH),
          allowInsecureAuth:
            process.env.SMTP_ALLOW_INSECURE_AUTH === "true" ||
            process.env.SMTP_ALLOW_INSECURE_AUTH === "1",
        };
      }),
    }),

    /**
     * The owner notices this person receives, across every team they own.
     * Stored as the keys turned off, so a switch added later is on for
     * everyone; the writes are jsonb set operations, so two tabs toggling
     * at once cannot undo each other.
     */
    mailPreferences: router({
      get: protectedProcedure.query(async ({ ctx }) => {
        return { optOuts: await mailOptOuts(ctx.db, ctx.session.user.id) };
      }),

      set: protectedProcedure
        .input(
          z.object({
            key: z.enum(MAIL_PREFERENCE_KEYS as [MailPreferenceKey, ...MailPreferenceKey[]]),
            enabled: z.boolean(),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          const u = schema.user;
          const without = sql`${u.mailOptOuts} - ${input.key}`;
          await ctx.db
            .update(u)
            .set({
              mailOptOuts: input.enabled
                ? without
                : sql`(${without}) || ${JSON.stringify([input.key])}::jsonb`,
              updatedAt: new Date(),
            })
            .where(eq(u.id, ctx.session.user.id));
          return { optOuts: await mailOptOuts(ctx.db, ctx.session.user.id) };
        }),
    }),

    /**
     * The account's language, which the dashboard and every account mail
     * use; the language switcher writes it alongside the cookie.
     */
    locale: router({
      set: protectedProcedure
        .input(z.object({ locale: z.enum(MAIL_LOCALES) }))
        .mutation(async ({ ctx, input }) => {
          await ctx.db
            .update(schema.user)
            .set({ locale: input.locale, updatedAt: new Date() })
            .where(eq(schema.user.id, ctx.session.user.id));
        }),
    }),

    unsubscribe: router({
      get: teamProcedure.query(async ({ ctx }) => {
        const [team] = await ctx.db
          .select({
            // The page falls back to the team name when no brand name is set;
            // the editor shows it as the placeholder rather than a stored value
            // so a later team rename keeps flowing through.
            teamName: schema.teams.name,
            brandName: schema.teams.unsubscribeBrandName,
            message: schema.teams.unsubscribeMessage,
            successMessage: schema.teams.unsubscribeSuccessMessage,
            redirectUrl: schema.teams.unsubscribeRedirectUrl,
            backgroundColor: schema.teams.unsubscribeBackgroundColor,
            textColor: schema.teams.unsubscribeTextColor,
            accentColor: schema.teams.unsubscribeAccentColor,
            hideBranding: schema.teams.unsubscribeHideBranding,
            logoRadius: schema.teams.unsubscribeLogoRadius,
            poweredBy: schema.teams.unsubscribePoweredBy,
            plan: schema.teams.plan,
            currentPeriodEnd: schema.teams.currentPeriodEnd,
          })
          .from(schema.teams)
          .where(eq(schema.teams.id, ctx.teamId));
        if (!team) throw new TRPCError({ code: "NOT_FOUND" });
        const { plan, currentPeriodEnd, ...cfg } = team;
        const locked = poweredByLocked({ plan, currentPeriodEnd });
        return { ...cfg, poweredBy: cfg.poweredBy || locked, poweredByLocked: locked };
      }),

      update: teamProcedure
        .input(
          z.object({
            brandName: nullableText(80),
            message: nullableText(500),
            successMessage: nullableText(500),
            redirectUrl: nullableHttpUrl,
            backgroundColor: nullableHexColor,
            textColor: nullableHexColor,
            accentColor: nullableHexColor,
            hideBranding: z.boolean(),
            logoRadius: z.enum(schema.unsubscribeLogoRadiusEnum.enumValues),
            poweredBy: z.boolean(),
          }),
        )
        .mutation(async ({ ctx, input }) => {
          assertCanManageMembers(ctx.role);
          const [team] = await ctx.db
            .select({ plan: schema.teams.plan, currentPeriodEnd: schema.teams.currentPeriodEnd })
            .from(schema.teams)
            .where(eq(schema.teams.id, ctx.teamId));
          if (!team) throw new TRPCError({ code: "NOT_FOUND" });
          // A plan that cannot hide the line keeps it on, whatever was sent.
          const poweredBy = input.poweredBy || poweredByLocked(team);
          await ctx.db
            .update(schema.teams)
            .set({
              unsubscribeBrandName: input.brandName,
              unsubscribeMessage: input.message,
              unsubscribeSuccessMessage: input.successMessage,
              unsubscribeRedirectUrl: input.redirectUrl,
              unsubscribeBackgroundColor: input.backgroundColor,
              unsubscribeTextColor: input.textColor,
              unsubscribeAccentColor: input.accentColor,
              unsubscribeHideBranding: input.hideBranding,
              unsubscribeLogoRadius: input.logoRadius,
              unsubscribePoweredBy: poweredBy,
            })
            .where(eq(schema.teams.id, ctx.teamId));
          return { ...input, poweredBy };
        }),
    }),

    usage: router({
      recent: teamProcedure
        .input(z.object({ days: z.number().int().min(1).max(30).optional() }).optional())
        .query(async ({ ctx, input }) => {
          const days = input?.days ?? 15;
          const today = utcDay(Date.now());
          const since = utcDay(Date.now() - (days - 1) * DAY_MS);

          const [team] = await ctx.db
            .select(QUOTA_COLUMNS)
            .from(schema.teams)
            .where(eq(schema.teams.id, ctx.teamId));
          if (!team) throw new TRPCError({ code: "NOT_FOUND" });
          // The API enforces plan caps only on cloud; self-host reports none.
          const quota = teamQuota(team, env.IS_CLOUD);

          const c = schema.usageCounters;
          const rows = await ctx.db
            .select({
              day: c.day,
              accepted: c.accepted,
              sent: c.sent,
              delivered: c.delivered,
              bounced: c.bounced,
              complained: c.complained,
              received: c.received,
            })
            .from(c)
            .where(and(eq(c.teamId, ctx.teamId), gte(c.day, since)))
            .orderBy(desc(c.day));

          const period =
            quota.kind === "month"
              ? {
                  accepted: (await readPeriodUsage(ctx.db, ctx.teamId, quota.periodStart)).accepted,
                  included: quota.included,
                  start: quota.periodStart,
                  end: quota.periodEnd,
                  overage: quota.overage,
                  overagePaused: quota.overagePaused === true,
                }
              : null;
          const todayRow = rows.find((r) => r.day === today);
          return {
            rows,
            today: {
              accepted: await readDailyUsage(ctx.db, ctx.teamId, quota, today),
              limit: quota.kind === "day" ? quota.limit : null,
              /** The cap and the bounce and complaint record belong to a Free pool. */
              pooled: quota.kind === "day" && quota.pool !== undefined,
            },
            /** The billing period a monthly plan counts against; null on a daily cap or self-host. */
            period,
            receiving: receivingEnabled()
              ? await receivingUsage(ctx.db, ctx.teamId, team, todayRow?.received ?? 0)
              : null,
          };
        }),
    }),
  });
}

/**
 * Received mail against its free allowance (receivingRule): the shared daily
 * cap on Free, twice the plan's volume per day or per billing period
 * otherwise, uncapped on self-host. `allowance` is null when nothing caps it.
 */
async function receivingUsage(db: Db, teamId: string, team: QuotaTeamRow, receivedToday: number) {
  const rule = receivingRule(team, isCloudDeployment());
  if (rule.kind !== "month") {
    return {
      kind: rule.kind,
      received: receivedToday,
      allowance:
        rule.kind === "day" ? rule.allowance : rule.kind === "shared_day" ? rule.quota.limit : null,
      perBilledEmail: RECEIVED_PER_BILLED_EMAIL,
    };
  }
  const p = schema.usagePeriods;
  const [period] = await db
    .select({ received: p.received })
    .from(p)
    .where(and(eq(p.teamId, teamId), eq(p.periodStart, rule.periodStart)));
  return {
    kind: rule.kind,
    received: period?.received ?? 0,
    allowance: rule.allowance,
    perBilledEmail: RECEIVED_PER_BILLED_EMAIL,
  };
}

/** The keys a person turned off, as stored; a key the app no longer knows is dropped on read. */
async function mailOptOuts(db: Db, userId: string): Promise<MailPreferenceKey[]> {
  const [row] = await db
    .select({ optOuts: schema.user.mailOptOuts })
    .from(schema.user)
    .where(eq(schema.user.id, userId));
  return (row?.optOuts ?? []).filter(isMailPreferenceKey);
}

export const settingsRouter = createSettingsRouter();
