import { emailProviders, env, receivingEnabled, sesEnabled } from "@millionsend/config";
import { getDb } from "@millionsend/db";
import { headers } from "next/headers";
import { getAuth } from "@/server/auth";
import { isInstanceOperator } from "@/server/instance-operator";
import { smtpRelayOffered } from "@/server/smtp";
import { SettingsTabsNav } from "./settings-tabs-nav";

/** Billing exists only on the hosted cloud; the SES and Cloudflare setups (the
 * instance's own accounts) only off it. Self-host never shows the former, cloud
 * never the latter. The SES tab shows only while SES is a provider; the
 * Cloudflare one always does off cloud, since it is where Cloudflare is set up.
 * The provider tabs follow EMAIL_PROVIDERS: the default route's comes first. */
export async function SettingsTabs() {
  const session = receivingEnabled()
    ? await getAuth().api.getSession({ headers: await headers() })
    : null;
  return (
    <SettingsTabsNav
      showBilling={env.IS_CLOUD}
      showSes={!env.IS_CLOUD && sesEnabled()}
      showCloudflare={!env.IS_CLOUD}
      providerOrder={emailProviders()}
      showSmtp={smtpRelayOffered()}
      showReceiving={session !== null && (await isInstanceOperator(getDb(), session.user.id))}
    />
  );
}
