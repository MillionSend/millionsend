"use client";

import { useTranslations } from "next-intl";
import { isCloudflareRoute, regionFlag, regionName } from "./regions";

/**
 * "🇧🇷 São Paulo (sa-east-1)" — flag + localized city + region code.
 * `list` renders the code faint in parens; `meta` renders it mono muted.
 */
export function RegionLabel({
  region,
  variant = "list",
}: {
  region: string;
  variant?: "list" | "meta";
}) {
  const t = useTranslations("domains");
  // Cloudflare's lane is named by its provider: no code to show beside it.
  if (isCloudflareRoute(region)) return <>{regionName(region, t)}</>;
  return (
    <>
      {regionFlag(region)} {regionName(region, t)}{" "}
      {variant === "list" ? (
        <span style={{ color: "var(--ms-faint)" }}>({region})</span>
      ) : (
        <span className="ms-mono" style={{ fontSize: 12, color: "var(--ms-muted)" }}>
          {region}
        </span>
      )}
    </>
  );
}
