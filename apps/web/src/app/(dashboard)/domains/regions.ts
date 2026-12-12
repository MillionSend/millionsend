import type { SesRegion } from "@millionsend/ses";

/**
 * Offered SES regions. Mirrors SES_REGIONS in @millionsend/ses — restated
 * here because that package's entry point is server-only (node:crypto) and
 * this list must reach the client bundle. The `satisfies` check keeps the
 * values within the canonical set.
 */
export const DOMAIN_REGIONS = [
  "us-east-1",
  "eu-west-1",
  "sa-east-1",
  "ap-northeast-1",
] as const satisfies readonly SesRegion[];

export type DomainRegion = (typeof DOMAIN_REGIONS)[number];

/** Whether a served region code has a localized name and flag; the wizard accepts any region name. */
export function isDomainRegion(code: string): code is DomainRegion {
  return (DOMAIN_REGIONS as readonly string[]).includes(code);
}

/**
 * The route of Cloudflare Email Service, stored as a domain's region next to
 * the SES codes. Mirrors CLOUDFLARE_REGION in @millionsend/config, restated
 * for the client bundle like DOMAIN_REGIONS.
 */
export const CLOUDFLARE_ROUTE = "cloudflare";

export function isCloudflareRoute(code: string): boolean {
  return code === CLOUDFLARE_ROUTE;
}

/**
 * The localized city name of a known region ("São Paulo"), the provider's
 * name for Cloudflare's lane, the raw code for any other served region.
 */
export function regionName(
  code: string,
  t: (key: `regions.${DomainRegion | typeof CLOUDFLARE_ROUTE}`) => string,
): string {
  if (isCloudflareRoute(code)) return t(`regions.${CLOUDFLARE_ROUTE}`);
  return isDomainRegion(code) ? t(`regions.${code}`) : code;
}

/**
 * "São Paulo (sa-east-1)" for an SES region; Cloudflare's lane needs no code
 * beside its name. `sesProvider`, given where several providers sit side by
 * side, leads an SES region's label ("Amazon SES · São Paulo (sa-east-1)").
 */
export function routeLabel(
  code: string,
  t: (key: `regions.${DomainRegion | typeof CLOUDFLARE_ROUTE}`) => string,
  sesProvider?: string,
): string {
  const flag = regionFlag(code);
  const name = regionName(code, t);
  if (isCloudflareRoute(code)) return name;
  const region = `${flag ? `${flag} ` : ""}${name} (${code})`;
  return sesProvider ? `${sesProvider} · ${region}` : region;
}

/** Flag emoji shown next to the localized region city name ("🇧🇷 São Paulo"). */
export const REGION_FLAGS: Record<DomainRegion, string> = {
  "us-east-1": "🇺🇸",
  "eu-west-1": "🇮🇪",
  "sa-east-1": "🇧🇷",
  "ap-northeast-1": "🇯🇵",
};

export function regionFlag(region: string): string {
  return REGION_FLAGS[region as DomainRegion] ?? "";
}
