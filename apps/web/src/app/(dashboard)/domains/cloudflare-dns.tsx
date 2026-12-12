"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { NoticeStrip } from "@/components/notice-strip";
import { useTRPC } from "@/lib/trpc";

/**
 * A domain on Cloudflare's lane lives in a zone on Cloudflare DNS, so
 * Cloudflare can write its records itself: one click instead of copying
 * each row. The records and status re-read afterwards; `onConfigured` runs
 * the page's own DNS check.
 */
export function CloudflareDnsNotice({
  id,
  canManage,
  onConfigured,
}: {
  id: string;
  /** Only admins may change DNS; others read that Cloudflare can do it. */
  canManage: boolean;
  onConfigured?: (() => void) | undefined;
}) {
  const t = useTranslations("domains");
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const configure = useMutation(
    trpc.domains.configureCloudflareDns.mutationOptions({
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: trpc.domains.records.queryKey({ id }) });
        void queryClient.invalidateQueries({ queryKey: trpc.domains.get.queryKey({ id }) });
        onConfigured?.();
      },
    }),
  );
  // Missing records are the ones Cloudflare is adding; any other code is a
  // record of the zone's own in the way, which only a person can settle.
  const conflicts = (configure.data?.issues ?? []).filter((code) => !code.endsWith(".missing"));
  const text = configure.isPending
    ? t("cloudflareDns.pending")
    : configure.isError
      ? t("cloudflareDns.error", { message: configure.error.message })
      : configure.data
        ? configure.data.ready
          ? t("cloudflareDns.ready")
          : conflicts.length > 0
            ? t("cloudflareDns.conflict", { issues: conflicts.join(", ") })
            : t("cloudflareDns.started")
        : t("cloudflareDns.body");
  return (
    <NoticeStrip
      tone={configure.isError || conflicts.length > 0 ? "danger" : "info"}
      text={text}
      {...(canManage && !configure.isPending
        ? { action: t("cloudflareDns.action"), onAction: () => configure.mutate({ id }) }
        : {})}
    />
  );
}
