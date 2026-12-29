"use client";

import { useQuery } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { NoticeStrip } from "@/components/notice-strip";
import { useTRPC } from "@/lib/trpc";

/**
 * Global deliverability notice. Renders nothing while the health query is
 * unresolved or "ok" (a thin strip needs no ghost — it would itself be the
 * layout shift it means to avoid). "warning" is an amber nudge; "paused" is a
 * red strip that mirrors the send guard's block. Both link to /metrics,
 * except on /metrics itself. SES stopping the team is a red strip too.
 */
export function DeliverabilityBanner() {
  const t = useTranslations("deliverability");
  const locale = useLocale();
  const onMetrics = usePathname() === "/metrics";
  const trpc = useTRPC();
  const { data } = useQuery(trpc.metrics.health.queryOptions());

  if (!data) return null;
  // Not the rates' to explain, so it links nowhere.
  if (data.sesStopped) return <NoticeStrip tone="danger" text={t("sendGuard.sesPaused")} />;
  if (data.status === "ok") return null;

  const reason =
    data.status === "paused"
      ? data.reasons.find((r) => r.tier === "paused")
      : data.reasons.find((r) => r.tier === "warning");
  if (!reason) return null;

  const pct = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const limit =
    reason.metric === "bounce" ? data.thresholds.pauseBounce : data.thresholds.pauseComplaint;
  const paused = data.status === "paused";
  const text = t(`banner.${data.status}.${reason.metric}`, {
    rate: pct.format(reason.rate),
    limit: pct.format(limit),
    days: reason.windowDays,
  });

  return (
    <NoticeStrip
      href={onMetrics ? undefined : "/metrics"}
      tone={paused ? "danger" : "warn"}
      text={text}
      action={onMetrics ? undefined : t("banner.action")}
    />
  );
}
