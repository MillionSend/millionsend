import { env } from "@millionsend/config";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PageHeader } from "@/components/page-header";
import { SettingsTabs } from "../settings-tabs";
import { CloudflareView } from "./cloudflare-view";

export default async function CloudflarePage() {
  // Like the SES setup, the instance's own Cloudflare account is a self-host
  // screen only: cloud sends through the operator's.
  if (env.IS_CLOUD) notFound();
  const t = await getTranslations("settings");
  return (
    <>
      <PageHeader title={t("cloudflare.title")} />
      <SettingsTabs />
      <CloudflareView />
    </>
  );
}
