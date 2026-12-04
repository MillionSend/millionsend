import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

// Billing concept only — deployment mode lives exclusively in env.IS_CLOUD;
// self-host ignores plan entirely (quota code guards on IS_CLOUD first).
// "system" marks the instance's own team (the one holding the account-mail
// sender domain): never billed, never capped, set by an operator, never by
// Stripe.
export const planEnum = pgEnum("plan", ["free", "starter", "pro", "scale", "system"]);

// Mirrors Stripe subscription statuses; "none" = never subscribed. The
// entitlement is `teams.plan`, written only by the verified Stripe webhook.
export const planStatusEnum = pgEnum("plan_status", [
  "none",
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "canceled",
  "incomplete",
]);

// Corner radius of the team logo on the hosted unsubscribe page.
export const unsubscribeLogoRadiusEnum = pgEnum("unsubscribe_logo_radius", [
  "square",
  "gentle",
  "rounded",
  "circle",
]);

/**
 * Why a team is suspended; owners hear about every reason but phishing and
 * review. `review` is the content monitor's own hold on a new team, pending
 * an operator's release or phishing suspension.
 */
export const suspensionReasonEnum = pgEnum("suspension_reason", [
  "manual",
  "reputation",
  "phishing",
  "non_payment",
  "review",
]);

/** What the inbound judge's flag does in a people's inbox: InboxSafety.flag_action. */
export const inboxFlagActionEnum = pgEnum("inbox_flag_action", ["warn", "quarantine"]);

export const teams = pgTable(
  "teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    plan: planEnum("plan").notNull().default("free"),
    // Emails included per billing period on a monthly plan — the rung the
    // team bought; null on daily plans. Written by the Stripe webhook only.
    planQuota: integer("plan_quota"),
    // Cloud-only Stripe linkage; all null/"none" on self-host.
    stripeCustomerId: text("stripe_customer_id").unique(),
    stripeSubscriptionId: text("stripe_subscription_id"),
    // The metered overage item on the subscription (every monthly plan
    // carries one); what it bills is what the worker reports, so the switch
    // below is the customer's choice, not the item's presence.
    stripeOverageItemId: text("stripe_overage_item_id"),
    // Sends past the included volume bill instead of stopping, up to the hard
    // cap. On by default, like the market; the customer turns it off in Billing.
    overageEnabled: boolean("overage_enabled").notNull().default(true),
    // The rung a scheduled downgrade moves to when the period renews; null
    // while none is pending. Mirrors the Stripe subscription schedule.
    pendingRung: text("pending_rung"),
    // A move up waiting on its payment: when Stripe drops it unpaid
    // (pending_update.expires_at); null while none waits. Overage reports
    // hold meanwhile, since Stripe bills nothing reported on the old price
    // between the request and the payment.
    moveUpPendingUntil: timestamp("move_up_pending_until", { withTimezone: true }),
    planStatus: planStatusEnum("plan_status").notNull().default("none"),
    // The Stripe billing period: monthly quotas count sends from its start.
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    // When Stripe will end the subscription (cancel_at); null while it renews.
    // Mirrored so a scheduled cancellation is a visible transition and the
    // reminder before it needs no Stripe call.
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    // SES tenant name for cloud reputation isolation; null on self-host.
    sesTenantName: text("ses_tenant_name"),
    // An operator-raised hard-bounce pause line for a team whose lists bounce
    // above the default for a known reason; null = PAUSE_BOUNCE_RATE. Kept
    // below SES's 10% account pause line by CHECK.
    bouncePauseRate: doublePrecision("bounce_pause_rate"),
    // Per-team customization of the hosted unsubscribe pages. All null =
    // the built-in defaults (wordmark, generic copy, in-place done state).
    unsubscribeBrandName: text("unsubscribe_brand_name"),
    unsubscribeMessage: text("unsubscribe_message"),
    unsubscribeRedirectUrl: text("unsubscribe_redirect_url"),
    // Page theme colors: 6-digit '#rrggbb' enforced by CHECK; null = default.
    unsubscribeBackgroundColor: text("unsubscribe_background_color"),
    unsubscribeTextColor: text("unsubscribe_text_color"),
    unsubscribeAccentColor: text("unsubscribe_accent_color"),
    // Default on: recipients should see the sender's brand, not MillionSend's.
    unsubscribeHideBranding: boolean("unsubscribe_hide_branding").notNull().default(true),
    unsubscribeLogoRadius: unsubscribeLogoRadiusEnum("unsubscribe_logo_radius")
      .notNull()
      .default("gentle"),
    // Success-state copy shown after preferences are saved.
    unsubscribeSuccessMessage: text("unsubscribe_success_message"),
    // "Powered by MillionSend" under the page. Default on; on the cloud a free
    // plan cannot turn it off (the settings router and the page enforce it).
    unsubscribePoweredBy: boolean("unsubscribe_powered_by").notNull().default(true),
    // Public URL of the uploaded team logo (S3-compatible storage), including a
    // ?v= cache-buster stamped at upload. Null = the initial-letter tile.
    logoUrl: text("logo_url"),
    // When the dashboard sent the team's one onboarding email from
    // ONBOARDING_EMAIL_FROM. Kept here, not read from emails: those rows
    // expire with retention, and the email must never go out twice.
    onboardingEmailSentAt: timestamp("onboarding_email_sent_at", { withTimezone: true }),
    // Operator overrides (instance console). A ceiling caps the team's UTC
    // day under its plan's limit (min of the two), on monthly plans too.
    dailySendCeiling: integer("daily_send_ceiling"),
    // While set, broadcasts park like a guardrail pause; transactional mail flows.
    broadcastsPausedByOperatorAt: timestamp("broadcasts_paused_by_operator_at", {
      withTimezone: true,
    }),
    // While set, every send is refused (API 403 team_suspended, SMTP 5xx) and
    // broadcasts in flight park; keys still authenticate, data stays.
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    suspensionReason: suspensionReasonEnum("suspension_reason"),
    suspensionNote: text("suspension_note"),
    // What a new people's inbox's safety.flag_action starts as.
    inboxFlagAction: inboxFlagActionEnum("inbox_flag_action").notNull().default("warn"),
    // Operator override: none of the team's domains warm up.
    warmupTrustedAt: timestamp("warmup_trusted_at", { withTimezone: true }),
    // When the operator was alerted to the team's send burst: once per team.
    sendBurstAlertedAt: timestamp("send_burst_alerted_at", { withTimezone: true }),
    // The user who created the team, set on Cloud only and never changed: on
    // the Free plan every team with the same value shares one daily cap and
    // one bounce and complaint record (free_pool_usage). Null on self-host.
    poolOwnerId: text("pool_owner_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("teams_pool_owner_idx").on(t.poolOwnerId),
    check(
      "teams_unsubscribe_background_color_hex",
      sql`${t.unsubscribeBackgroundColor} ~ '^#[0-9a-fA-F]{6}$'`,
    ),
    check(
      "teams_bounce_pause_rate_range",
      sql`${t.bouncePauseRate} > 0.05 and ${t.bouncePauseRate} <= 0.08`,
    ),
    check("teams_unsubscribe_text_color_hex", sql`${t.unsubscribeTextColor} ~ '^#[0-9a-fA-F]{6}$'`),
    check(
      "teams_unsubscribe_accent_color_hex",
      sql`${t.unsubscribeAccentColor} ~ '^#[0-9a-fA-F]{6}$'`,
    ),
  ],
);
