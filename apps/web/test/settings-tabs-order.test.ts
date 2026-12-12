import { describe, expect, it, vi } from "vitest";
import { orderProviderTabs } from "@/app/(dashboard)/settings/settings-tabs-nav";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ push: () => {} }),
}));

const TABS = [
  { key: "settings" },
  { key: "billing" },
  { key: "ses" },
  { key: "cloudflare" },
  { key: "smtp" },
] as const;

const keys = (order: readonly string[]) => orderProviderTabs(TABS, order).map((tab) => tab.key);

describe("orderProviderTabs", () => {
  it("keeps the listed order while SES is the default provider", () => {
    expect(keys(["ses", "cloudflare"])).toEqual([
      "settings",
      "billing",
      "ses",
      "cloudflare",
      "smtp",
    ]);
    expect(keys(["ses"])).toEqual(["settings", "billing", "ses", "cloudflare", "smtp"]);
  });

  it("puts Cloudflare Email Service first, in the providers' own slots, when it is the default", () => {
    expect(keys(["cloudflare", "ses"])).toEqual([
      "settings",
      "billing",
      "cloudflare",
      "ses",
      "smtp",
    ]);
    expect(keys(["cloudflare"])).toEqual(["settings", "billing", "cloudflare", "ses", "smtp"]);
  });

  it("falls back to the listed order with no providers given", () => {
    expect(keys([])).toEqual(["settings", "billing", "ses", "cloudflare", "smtp"]);
  });
});
