import { en, enPhrases } from "./account-mail/en.js";
import { ptBR, ptBRPhrases } from "./account-mail/pt-BR.js";
import { fillMailTemplate } from "./customer-text.js";
import { accountMailCard, fillTemplate } from "./html.js";
import { type Plan, planLabel, teamRung } from "./plans.js";

/** The languages account mail is written in; the dashboard's own two. */
export const MAIL_LOCALES = ["en", "pt-BR"] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];

export function isMailLocale(value: unknown): value is MailLocale {
  return typeof value === "string" && (MAIL_LOCALES as readonly string[]).includes(value);
}

/** Every email the instance sends about accounts, teams, billing and sends. */
export const ACCOUNT_MAIL_KINDS = [
  "welcome",
  "password_changed",
  "mcp.connected",
  "api_key.created",
  "webhook.secret_rotated",
  "member.joined",
  "domain.verified",
  "domain.lost",
  "domain.lost.identity",
  "domain.waiting",
  "domain.limit_lifted",
  "domain.limit_kept",
  "domain.limit_requested",
  "broadcast.sent",
  "broadcast.sending",
  "broadcast.held_quota",
  "broadcast.held",
  "advice.use_broadcasts",
  "quota.warning",
  "quota.reached",
  "quota.paused",
  "quota.monthly_warning",
  "quota.monthly_reached",
  "deliverability.warning",
  "deliverability.paused",
  "warmup.paused",
  "warmup.done",
  "webhook.failing",
  "webhook.auto_disabled",
  "webhook.backlog",
  "inbox.attention",
  "billing.payment_failed",
  "billing.plan_activated",
  "billing.plan_changed",
  "billing.cancel_scheduled",
  "billing.cancel_reminder",
  "billing.downgraded",
  "team.broadcasts_paused",
  "team.suspended",
  "team.reinstated",
  "team.sending_pause_lifted",
  "monitor.alert",
  "monitor.broadcasts_paused",
  "monitor.team_held",
  "monitor.team_linked",
  "monitor.new_account_held",
  "monitor.degraded",
  "monitor.media_blocked",
  "monitor.digest",
] as const;
export type AccountMailKind = (typeof ACCOUNT_MAIL_KINDS)[number];

/** One catalog entry: `{slot}` placeholders are filled from the caller's values. */
export interface AccountMailEntry {
  subject: string;
  /** Large type above the body, for the one figure the mail is about. */
  heading?: string;
  body: string[];
  button: string;
  muted?: string[];
  /** Sentences a caller picks by key and fills in as a value, e.g. a payment's retry line. */
  extra?: Record<string, string>;
}

export interface MailContent {
  subject: string;
  html: string;
  text: string;
}

const CATALOGS: Record<MailLocale, Record<AccountMailKind, AccountMailEntry>> = {
  en,
  "pt-BR": ptBR,
};

export type MailPhraseKey = "capUpToDay" | "capUpToMonth" | "capNone";

const PHRASES: Record<MailLocale, Record<MailPhraseKey, string>> = {
  en: enPhrases,
  "pt-BR": ptBRPhrases,
};

/** The free plan's daily cap as the mails print it. */
export function freeCapText(locale: MailLocale): string {
  return teamRung("free", null).included.toLocaleString(locale);
}

/** What a plan lets a team send, as a clause: "up to 1,500 emails a day" / "up to 100,000 emails a month". */
export function planCapPhrase(locale: MailLocale, plan: Plan, planQuota: number | null): string {
  if (plan === "system") return PHRASES[locale].capNone;
  const rung = teamRung(plan, planQuota);
  return fillTemplate(PHRASES[locale][rung.period === "day" ? "capUpToDay" : "capUpToMonth"], {
    n: rung.included.toLocaleString(locale),
  });
}

/** A calendar date in the reader's language, on the UTC day billing and quotas run on. */
export function formatMailDate(locale: MailLocale, date: Date): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(date);
}

/** Days ahead of a scheduled cancellation at which owners are reminded. */
export const CANCEL_REMINDER_DAYS = 3;

export interface PlanSnapshot {
  plan: Plan;
  planQuota: number | null;
  currentPeriodEnd: Date | null;
  cancelAt: Date | null;
}

export interface PlanMove {
  kind: "billing.plan_activated" | "billing.plan_changed" | "billing.downgraded";
  /** Claim key every surface computes alike, so the first to notice is the one that speaks. */
  periodKey: string;
  values: (locale: MailLocale, team: string) => Record<string, string>;
}

/**
 * What a team's owners hear when its plan moved from `before` to `after`,
 * read off the team row rather than the event, so the Stripe webhook, the
 * daily reconcile and the grace sweep agree on the mail and on its claim.
 */
export function planMove(
  before: PlanSnapshot,
  after: PlanSnapshot,
  now: Date = new Date(),
): PlanMove | null {
  // The instance's own team is never billed: a move into or out of the
  // system plan is an operator's action, not news for the owners.
  if (before.plan === "system" || after.plan === "system") return null;
  const freeCap = freeCapText;
  const beforeRung = teamRung(before.plan, before.planQuota);
  const afterRung = teamRung(after.plan, after.planQuota);
  if (before.plan !== "free" && after.plan === "free") {
    // The plan cannot have outlived a scheduled cancellation, its period, or today.
    const ended = [before.cancelAt, before.currentPeriodEnd, now]
      .filter((d): d is Date => d !== null)
      .reduce((a, b) => (a < b ? a : b));
    return {
      kind: "billing.downgraded",
      periodKey: before.currentPeriodEnd?.toISOString() ?? "none",
      values: (locale, team) => ({
        team,
        plan: planLabel(before.plan, before.planQuota),
        date: formatMailDate(locale, ended),
        freeCap: freeCap(locale),
      }),
    };
  }
  const period = after.currentPeriodEnd?.toISOString() ?? "none";
  if (before.plan === "free" && after.plan !== "free") {
    return {
      kind: "billing.plan_activated",
      periodKey: `${afterRung.key}:${period}`,
      values: (locale, team) => ({
        team,
        plan: planLabel(after.plan, after.planQuota),
        cap: planCapPhrase(locale, after.plan, after.planQuota),
      }),
    };
  }
  // A move between rungs of one plan is a change like any other: the cap moved.
  if (beforeRung.key !== afterRung.key) {
    return {
      kind: "billing.plan_changed",
      periodKey: `${beforeRung.key}>${afterRung.key}:${period}`,
      values: (locale, team) => ({
        team,
        old: planLabel(before.plan, before.planQuota),
        new: planLabel(after.plan, after.planQuota),
        cap: planCapPhrase(locale, after.plan, after.planQuota),
      }),
    };
  }
  return null;
}

/** A rate as the mails print it, to two decimals: "5.00%" / "5,00%". */
export function formatMailPercent(locale: MailLocale, rate: number): string {
  return new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(rate);
}

/** How long something has waited, coarsely: "3 h", or "12 min" under an hour. */
export function formatMailAge(ms: number): string {
  return ms >= 3_600_000
    ? `${Math.floor(ms / 3_600_000)} h`
    : `${Math.max(1, Math.floor(ms / 60_000))} min`;
}

/** A moment in the reader's language, said in UTC so two readers agree on it. */
export function formatMailDateTime(locale: MailLocale, date: Date): string {
  const at = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date);
  return `${at} UTC`;
}

/** A phrase from an entry's `extra`, filled; the caller passes it back in as a value. */
export function accountMailPhrase(input: {
  locale: MailLocale;
  kind: AccountMailKind;
  key: string;
  values?: Record<string, string>;
}): string {
  const phrase = CATALOGS[input.locale][input.kind].extra?.[input.key];
  if (phrase === undefined) throw new Error(`no phrase ${input.key} for ${input.kind}`);
  return fillMailTemplate(phrase, input.values ?? {});
}

/**
 * Counts as one list for a sentence, zeros left out: "1 email in quarantine and
 * 2 sends refused…", each from the entry's `<name>.one` or `<name>.other` phrase.
 */
export function mailCountList(
  locale: MailLocale,
  kind: AccountMailKind,
  counts: Record<string, number>,
): string {
  const items = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([name, n]) =>
      accountMailPhrase({
        locale,
        kind,
        // Not Intl.PluralRules: it answers "many" for pt-BR millions. With zeros
        // left out, 1 is the only singular in both languages.
        key: `${name}.${n === 1 ? "one" : "other"}`,
        values: { n: n.toLocaleString(locale) },
      }),
    );
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(items);
}

/**
 * Renders one kind in one language on the shared card; `url` is the button's
 * target. A paragraph that fills to nothing is left out, so an optional one
 * is a slot its caller passes empty.
 */
export function buildAccountMail(input: {
  kind: AccountMailKind;
  locale: MailLocale;
  url: string;
  values?: Record<string, string>;
  /** Paragraphs after the body, already filled: one per item of a list. */
  lines?: string[];
}): MailContent {
  const entry: AccountMailEntry = CATALOGS[input.locale][input.kind];
  const fill = (template: string) => fillMailTemplate(template, input.values ?? {});
  return {
    subject: fill(entry.subject),
    ...accountMailCard({
      ...(entry.heading ? { heading: fill(entry.heading) } : {}),
      paragraphs: [...entry.body.map(fill), ...(input.lines ?? [])].filter((p) => p.trim() !== ""),
      button: fill(entry.button),
      url: input.url,
      muted: (entry.muted ?? []).map(fill),
    }),
  };
}
