"use client";

import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useActiveTabInView } from "@/lib/use-active-tab-in-view";
import { useTeamRole } from "@/lib/use-team-role";

const TABS = [
  { key: "settings", href: "/settings" },
  { key: "usage", href: "/settings/usage" },
  { key: "billing", href: "/settings/billing" },
  { key: "ses", href: "/settings/ses" },
  { key: "cloudflare", href: "/settings/cloudflare" },
  { key: "receiving", href: "/settings/receiving" },
  { key: "smtp", href: "/settings/smtp" },
  { key: "mcp", href: "/settings/mcp" },
  { key: "connectedApps", href: "/settings/connected-apps" },
  { key: "notifications", href: "/settings/notifications" },
  { key: "unsubscribe", href: "/settings/unsubscribe" },
  { key: "audit", href: "/settings/audit" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

/** The sending providers' setup tabs, which trade places by preference. */
const PROVIDER_TABS: readonly TabKey[] = ["ses", "cloudflare"];

/**
 * TABS with the provider tabs reordered among their own slots: the ones in
 * `providerOrder` first, in its order, then the rest as listed.
 */
export function orderProviderTabs<T extends { key: TabKey }>(
  tabs: readonly T[],
  providerOrder: readonly string[],
): T[] {
  const rank = (key: TabKey) => {
    const at = providerOrder.indexOf(key);
    return at === -1 ? providerOrder.length + PROVIDER_TABS.indexOf(key) : at;
  };
  const providers = tabs
    .filter((tab) => PROVIDER_TABS.includes(tab.key))
    .sort((a, b) => rank(a.key) - rank(b.key));
  let next = 0;
  return tabs.map((tab) => (PROVIDER_TABS.includes(tab.key) ? (providers[next++] ?? tab) : tab));
}

export function SettingsTabsNav({
  showBilling,
  showSes,
  showCloudflare,
  showSmtp,
  showReceiving,
  providerOrder = [],
}: {
  showBilling: boolean;
  showSes: boolean;
  showCloudflare: boolean;
  /** EMAIL_PROVIDERS, the default first; the provider tabs follow it. */
  providerOrder?: readonly string[];
  showSmtp: boolean;
  /** The instance takes mail and the viewer is its operator. */
  showReceiving: boolean;
}) {
  const t = useTranslations("settings.tabs");
  const ti = useTranslations("inboxes");
  const router = useRouter();
  const pathname = usePathname();
  const role = useTeamRole();
  // Unlisted keys are always shown; each page gates itself too, so a hidden
  // tab is a missing route rather than a hidden link.
  const visible: Partial<Record<TabKey, boolean>> = {
    billing: showBilling,
    ses: showSes,
    cloudflare: showCloudflare,
    smtp: showSmtp,
    receiving: showReceiving,
    audit: role === "owner" || role === "admin",
  };
  const tabsRef = useActiveTabInView(pathname);
  return (
    <div ref={tabsRef} className="ms-tabs bleed" style={{ marginBottom: 24 }}>
      {orderProviderTabs(TABS, providerOrder)
        .filter((tab) => visible[tab.key] ?? true)
        .map(({ key, href }) => (
          <button
            key={key}
            type="button"
            className={pathname === href ? "active" : ""}
            onClick={() => router.push(href)}
          >
            {key === "receiving" ? ti("settingsReceiving.title") : t(key)}
          </button>
        ))}
    </div>
  );
}
