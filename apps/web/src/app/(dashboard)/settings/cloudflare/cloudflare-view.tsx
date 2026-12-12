"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { CopyBlock, CopyChip } from "@/components/copy-chip";
import { Skeleton } from "@/components/skeleton";
import { BtnSpinner } from "@/components/spinner";
import { StatusBadge } from "@/components/status-badge";
import { MarkerRail } from "@/components/stepper";
import { WarnCard } from "@/components/warn-card";
import { codeRichTags } from "@/lib/code-rich-tags";
import { useTRPC } from "@/lib/trpc";

const API_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 16,
        padding: "12px 0",
        borderBottom: "1px solid var(--ms-line)",
      }}
    >
      <div className="ms-microlabel" style={{ width: 128, flex: "none" }}>
        {label}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
        {children}
      </div>
    </div>
  );
}

function Step({
  marker,
  done = false,
  last = false,
  title,
  children,
}: {
  marker: string;
  done?: boolean;
  last?: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="ms-step" style={{ display: "flex", gap: 18 }}>
      <MarkerRail
        marker={marker}
        done={done}
        line={!last}
        color={done ? "var(--ms-success)" : "var(--ms-bone)"}
      />
      <div style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : 24 }}>
        <h2
          className="ms-display"
          style={{
            fontSize: "var(--ms-fs-h2)",
            lineHeight: 1,
            color: "var(--ms-bone)",
            margin: "0 0 14px",
          }}
        >
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

const muted: React.CSSProperties = {
  margin: "0 0 12px",
  fontSize: 13,
  color: "var(--ms-muted)",
  lineHeight: 1.55,
};

/**
 * Settings → Cloudflare: what the deployment needs to send through
 * Cloudflare Email Service, read from env (never a secret's value), a live
 * read of the account's sending limits, and the events Worker's setup.
 */
export function CloudflareView() {
  const t = useTranslations("settings.cloudflare");
  const locale = useLocale();
  const trpc = useTRPC();
  const readiness = useQuery(trpc.system.cloudflareReadiness.queryOptions());
  // Run on demand only: "Test connection" asks Cloudflare.
  const account = useQuery({ ...trpc.system.cloudflareAccount.queryOptions(), enabled: false });
  const r = readiness.data;
  const number = new Intl.NumberFormat(locale);

  const envBlock = [
    `EMAIL_PROVIDERS=${r?.isDefault || !r?.sesEnabled ? "cloudflare" : "ses,cloudflare"}`,
    `CLOUDFLARE_ACCOUNT_ID=${r?.accountId ?? "<account id>"}`,
    "CLOUDFLARE_API_TOKEN=<token>",
    "CLOUDFLARE_EVENTS_SECRET=<openssl rand -hex 32>",
  ].join("\n");
  const workerBlock = [
    "cd apps/cloudflare-events",
    "npx wrangler queues create millionsend-email-events",
    "npx wrangler queues create millionsend-email-events-dlq",
    "npx wrangler secret put MILLIONSEND_EVENTS_SECRET",
    `npx wrangler deploy --var MILLIONSEND_EVENTS_URL:${r?.eventsUrl ?? "https://<api-host>/cloudflare/events"}`,
  ].join("\n");

  return (
    <div style={{ maxWidth: 760, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 20 }}>
      {r && !r.enabled ? (
        <WarnCard flush>
          <strong style={{ display: "block", marginBottom: 2 }}>{t("disabledTitle")}</strong>
          {t.rich("disabledBody", codeRichTags)}
        </WarnCard>
      ) : null}
      {r?.enabled && !r.eventsSecretConfigured ? (
        <WarnCard flush>
          <strong style={{ display: "block", marginBottom: 2 }}>{t("noEventsTitle")}</strong>
          {t.rich("noEventsBody", codeRichTags)}
        </WarnCard>
      ) : null}

      <section className="ms-card" style={{ padding: 24 }}>
        <p style={{ margin: "0 0 4px", fontSize: 14, color: "var(--ms-bone)" }}>{t("intro")}</p>
        <p style={{ ...muted, margin: "0 0 18px" }}>{t("subtitle")}</p>

        <FieldRow label={t("provider")}>
          {r ? (
            <span>
              <StatusBadge
                status={r.enabled ? "verified" : "pending"}
                label={r.enabled ? (r.isDefault ? t("enabledDefault") : t("enabled")) : t("off")}
              />
            </span>
          ) : (
            <Skeleton width={120} height={22} />
          )}
        </FieldRow>
        <FieldRow label={t("accountId")}>
          {r ? (
            r.accountId ? (
              <CopyChip value={r.accountId} />
            ) : (
              <span style={{ fontSize: 13, color: "var(--ms-muted)" }}>{t("unset")}</span>
            )
          ) : (
            <Skeleton width={240} height={26} radius="var(--ms-r-input)" />
          )}
        </FieldRow>
        <FieldRow label={t("token")}>
          {r ? (
            <span style={{ fontSize: 13, color: "var(--ms-bone)" }}>
              {r.credentialsConfigured ? t("set") : t("unset")}
            </span>
          ) : (
            <Skeleton width={80} height={20} />
          )}
        </FieldRow>
        <FieldRow label={t("events")}>
          {r ? (
            <span style={{ fontSize: 13, color: "var(--ms-bone)" }}>
              {r.eventsSecretConfigured ? t("eventsOn") : t("eventsOff")}
            </span>
          ) : (
            <Skeleton width={80} height={20} />
          )}
        </FieldRow>
        <FieldRow label={t("maxSendRate")}>
          {r ? (
            <span className="ms-mono" style={{ fontSize: 13, color: "var(--ms-bone)" }}>
              {t("perSecond", { rate: r.maxSendRate })}
            </span>
          ) : (
            <Skeleton width={80} height={20} />
          )}
        </FieldRow>

        <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 18 }}>
          <button
            type="button"
            className="ms-btn ms-btn-secondary"
            disabled={!r?.credentialsConfigured || account.isFetching}
            onClick={() => void account.refetch()}
          >
            <BtnSpinner on={account.isFetching} />
            {t("test")}
          </button>
          {account.data && !account.isFetching ? (
            account.data.ok ? (
              <span style={{ fontSize: 13, color: "var(--ms-success)" }}>{t("testOk")}</span>
            ) : (
              <span style={{ fontSize: 13, color: "var(--ms-danger)" }}>
                {account.data.kind === "credentials"
                  ? t("testCredentials")
                  : account.data.kind === "unconfigured"
                    ? t("testUnconfigured")
                    : t("testUnreachable", { message: account.data.message ?? "" })}
              </span>
            )
          ) : null}
        </div>

        {account.data?.ok && !account.isFetching ? (
          <div style={{ marginTop: 14 }}>
            <FieldRow label={t("recipients")}>
              <span style={{ fontSize: 13, color: "var(--ms-bone)" }}>
                {account.data.recipientMode === "arbitrary"
                  ? t("recipientsAny")
                  : t("recipientsVerified")}
              </span>
            </FieldRow>
            <FieldRow label={t("quota")}>
              <span className="ms-mono" style={{ fontSize: 13, color: "var(--ms-bone)" }}>
                {account.data.quota
                  ? t("quotaValue", {
                      value: number.format(account.data.quota.value),
                      unit: account.data.quota.unit,
                    })
                  : t("quotaNone")}
              </span>
            </FieldRow>
            <FieldRow label={t("used")}>
              <span className="ms-mono" style={{ fontSize: 13, color: "var(--ms-bone)" }}>
                {number.format(account.data.usage?.sent ?? 0)}
              </span>
            </FieldRow>
          </div>
        ) : null}
      </section>

      <section className="ms-card" style={{ padding: 24 }}>
        <Step marker="01" done={Boolean(r?.credentialsConfigured)} title={t("steps.token.title")}>
          <p style={muted}>
            {t.rich("steps.token.body", {
              ...codeRichTags,
              link: (chunks) => (
                <a href={API_TOKENS_URL} target="_blank" rel="noreferrer">
                  {chunks} ↗
                </a>
              ),
            })}
          </p>
          <CopyBlock value={envBlock} />
        </Step>
        <Step marker="02" done={Boolean(r?.eventsSecretConfigured)} title={t("steps.worker.title")}>
          <p style={muted}>{t.rich("steps.worker.body", codeRichTags)}</p>
          <CopyBlock value={workerBlock} />
          <p style={{ ...muted, margin: "12px 0 0" }}>
            {t.rich("steps.worker.subscribe", codeRichTags)}
          </p>
        </Step>
        <Step marker="03" last title={t("steps.domains.title")}>
          <p style={muted}>{t.rich("steps.domains.body", codeRichTags)}</p>
          <Link href="/domains/new" className="ms-btn ms-btn-secondary">
            {t("steps.domains.action")}
          </Link>
        </Step>
      </section>
    </div>
  );
}
