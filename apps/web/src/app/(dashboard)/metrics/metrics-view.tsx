"use client";

import {
  GUARDRAIL_WINDOW_DAYS,
  WARN_BOUNCE_RATE,
  WARN_COMPLAINT_RATE,
} from "@millionsend/core/deliverability";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { inferRouterOutputs } from "@trpc/server";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { ChartTip, LineChart } from "@/components/line-chart";
import { Odometer } from "@/components/odometer";
import { PageHeader } from "@/components/page-header";
import { Select } from "@/components/select";
import { Skeleton } from "@/components/skeleton";
import { CircleInfoGlyph } from "@/components/tooltip";
import { codeRichTags } from "@/lib/code-rich-tags";
import { capitalize, formatDayUtc } from "@/lib/format";
import { type ChartPointer, trackedPointer } from "@/lib/panel-placement";
import { BAND_TONE, formatScoreTenths } from "@/lib/score-band";
import { useTRPC } from "@/lib/trpc";
import { oneOf, useUrlState } from "@/lib/url-state";
import type { AppRouter } from "@/server/routers";
import { ScoreDetailsDrawer } from "./score-details";

const RANGES = [7, 15, 30] as const;
type Range = (typeof RANGES)[number];
const VIEWS = ["sent", "received"] as const;

/**
 * Rate-card geometry from the canvas: 120px bar area, dashed risk line at a
 * fixed top offset — bars scale so the threshold rate lands exactly on the
 * line (bounce line at top 6px → 114px = 4%; complaint at 14px → 106px = 0.05%).
 */
const BAR_AREA = 120;
const BAR_GAP = 4;
const BOUNCE = { threshold: WARN_BOUNCE_RATE, lineTop: 6 };
const COMPLAINT = { threshold: WARN_COMPLAINT_RATE, lineTop: 14 };
/**
 * A complaint counts on the day its mail went out and can arrive days later,
 * so the complaint card's newest days are still filling.
 */
const COMPLAINT_COLLECTING_DAYS = 3;

/**
 * Daily series on the main chart, in tooltip order. Sent is the muted
 * baseline; delivered carries the one area fill; clicked takes the violet
 * clicked hue (the info family's second step) so it separates from opened.
 */
const CHART_SERIES = [
  { key: "sent", color: "var(--ms-muted)" },
  { key: "delivered", color: "var(--ms-success)", area: true },
  { key: "opened", color: "var(--ms-info)" },
  { key: "clicked", color: "var(--ms-dot-clicked)" },
  { key: "bounced", color: "var(--ms-danger)" },
  { key: "complained", color: "var(--ms-warn)" },
] as const;

type MetricsOutput = inferRouterOutputs<AppRouter>["metrics"];
type AllTime = Pick<
  MetricsOutput["window"],
  "allTimeSent" | "allTimeDelivered" | "allTimeReceived"
>;

const RECEIVED_COLOR = "var(--ms-info)";
const HELD_COLOR = "var(--ms-danger)";

type Bar = {
  day: string;
  height: number;
  dayLabel: string;
  detail: string;
  partial: boolean;
};
/** One day of a rate card: its events over the sends that rate divides by. */
type RateDay = { day: string; count: number; sent: number };
type EngagementDay = { day: string; delivered: number; opened: number; clicked: number };

function rateBars(
  days: RateDay[],
  geometry: { threshold: number; lineTop: number },
  fmtPct: Intl.NumberFormat,
  ofSent: (count: number, sent: number) => string,
  noSends: (count: number) => string,
  formatDay: (day: string) => string,
  partialFrom: string,
): Bar[] {
  const pxPerThreshold = BAR_AREA - geometry.lineTop;
  return days.map((d) => {
    // A day with no sends has no rate: its count is never 0% of nothing.
    const rate = d.sent > 0 ? d.count / d.sent : null;
    return {
      day: d.day,
      height:
        rate === null
          ? 0
          : Math.min(BAR_AREA, Math.round((rate / geometry.threshold) * pxPerThreshold)),
      dayLabel: formatDay(d.day),
      detail:
        rate === null ? noSends(d.count) : `${fmtPct.format(rate)} · ${ofSent(d.count, d.sent)}`,
      // Only mail that went out can still draw more.
      partial: d.sent > 0 && d.day >= partialFrom,
    };
  });
}

/**
 * Engagement has no risk threshold (higher is better), so bars scale to the
 * window's own peak rate instead of a fixed line. Rate is against delivered —
 * a message must land before it can be opened or clicked.
 */
function engagementBars(
  days: EngagementDay[],
  count: (d: EngagementDay) => number,
  fmtPct: Intl.NumberFormat,
  fmt: Intl.NumberFormat,
  formatDay: (day: string) => string,
  today: string,
): Bar[] {
  const rates = days.map((d) => (d.delivered > 0 ? count(d) / d.delivered : 0));
  const max = Math.max(0, ...rates);
  return days.map((d, i) => {
    const rate = rates[i] ?? 0;
    return {
      day: d.day,
      height: max > 0 ? Math.round((rate / max) * BAR_AREA) : 0,
      dayLabel: formatDay(d.day),
      detail: `${fmtPct.format(rate)} · ${fmt.format(count(d))}`,
      partial: d.day === today,
    };
  });
}

function KpiValue({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="ms-microlabel">{label}</div>
      <div className="ms-digits" style={{ fontSize: "var(--ms-fs-kpi)", lineHeight: 1.1 }}>
        {children}
      </div>
    </div>
  );
}

function RateCard(props: {
  label: string;
  headline: string;
  color: string;
  bars: Bar[];
  rowLabel: string;
  rowCount: string;
  rowPct: string;
  // Bounce/complaint: dashed danger line the bars are scaled against.
  risk?: { label: string; lineTop: number };
  // Engagement: neutral denominator note (no threshold — higher is better).
  note?: string;
  // Tooltip suffix for a bar whose day is still being counted.
  partialNote: string;
  // Muted second footer row for what deliberately stays out of the headline.
  secondary?: { label: string; note: string; hint: string; count: string; pct: string } | undefined;
  /** More footer rows, under the headline's own. */
  children?: React.ReactNode;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ index: number; pointer: ChartPointer } | null>(null);
  const hoveredBar = hover ? props.bars[hover.index] : undefined;

  // Same mechanics as the line chart: track the pointer over the whole bar
  // area (a thin bar is no hit target) and snap to the nearest bar's pitch —
  // bars flex to fill the card, so the pitch comes from the measured width.
  function track(event: React.PointerEvent<HTMLDivElement>) {
    if (props.bars.length === 0) return;
    const pointer = trackedPointer(event);
    const pitch = pointer.width / props.bars.length;
    const index = Math.min(props.bars.length - 1, Math.max(0, Math.floor(pointer.x / pitch)));
    setHover({ index, pointer });
  }

  return (
    // min-width 0: a row that ellipsizes must not widen the card past its share of the pair.
    <div className="ms-kpi-card" style={{ flex: 1, minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 8px" }}>
        <div className="ms-microlabel">{props.label}</div>
        {props.note ? (
          <span
            className="ms-mono"
            style={{ fontSize: 10, color: "var(--ms-faint)", whiteSpace: "nowrap" }}
          >
            {props.note}
          </span>
        ) : null}
      </div>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          gap: "4px 12px",
          marginTop: 6,
        }}
      >
        <div className="ms-digits" style={{ fontSize: "var(--ms-fs-kpi)", lineHeight: 1.1 }}>
          {props.headline}
        </div>
        {props.risk ? (
          <span
            className="ms-chart-key"
            style={
              {
                marginLeft: "auto",
                color: "var(--ms-muted)",
                "--ms-key": "var(--ms-danger)",
              } as React.CSSProperties
            }
          >
            {props.risk.label}
          </span>
        ) : null}
      </div>
      <div
        ref={areaRef}
        style={{ position: "relative", marginTop: 16, touchAction: "pan-y" }}
        onPointerMove={track}
        onPointerDown={track}
        onPointerLeave={() => setHover(null)}
        onPointerCancel={() => setHover(null)}
      >
        {hover ? (
          // Hovered-day column band (mirrors the line chart's): percent-based
          // so it needs no measurement; the bars row is positioned to paint
          // above it.
          <span
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${(hover.index / props.bars.length) * 100}%`,
              width: `${100 / props.bars.length}%`,
              background: "var(--ms-panel-raised)",
            }}
          />
        ) : null}
        <div
          style={{
            position: "relative",
            display: "flex",
            alignItems: "flex-end",
            gap: BAR_GAP,
            height: BAR_AREA,
          }}
        >
          {props.bars.map((bar, index) => (
            <span
              key={bar.day}
              style={{
                // Bars share the row evenly so the window always spans the
                // card end-to-end, whatever the day count.
                flex: "1 1 0",
                // 2px floor keeps zero days visible as a baseline stub.
                height: Math.max(2, bar.height),
                background: props.color,
                // A day still being counted sits lighter than the settled ones.
                opacity: bar.partial
                  ? hover?.index === index
                    ? 0.55
                    : 0.4
                  : hover?.index === index
                    ? 1
                    : 0.85,
                borderRadius: 1,
              }}
            />
          ))}
        </div>
        {hover && hoveredBar ? (
          <ChartTip plot={areaRef} pointer={hover.pointer}>
            <div className="ms-mono" style={{ fontSize: 11, color: "var(--ms-muted)" }}>
              {hoveredBar.dayLabel}
              {hoveredBar.partial ? ` · ${props.partialNote}` : ""}
            </div>
            <div
              className="ms-mono"
              style={{ fontSize: 12, color: "var(--ms-bone)", marginTop: 3 }}
            >
              {hoveredBar.detail}
            </div>
          </ChartTip>
        ) : null}
        {props.risk ? (
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: props.risk.lineTop,
              borderTop: "1px dashed var(--ms-danger)",
            }}
          />
        ) : null}
      </div>
      <div style={{ marginTop: 12 }}>
        <RateRow
          dot={props.color}
          label={props.rowLabel}
          count={props.rowCount}
          pct={props.rowPct}
          pctColor="var(--ms-bone)"
        />
        {props.secondary ? (
          <RateRow {...props.secondary} dot="var(--ms-faint)" pctColor="var(--ms-muted)" />
        ) : null}
        {props.children}
      </div>
    </div>
  );
}

/**
 * A rate card's footer row: dot, label, an optional muted note, the figures.
 * When the three don't fit one line, note and figures move under the label
 * together: the label keeps its line whole and the figures stay at the right
 * edge. Everything rides the label's baseline: the smaller mono note sits on
 * it rather than floating above the x-height, and the dot, having no text,
 * rests its bottom edge on it, which centres it on the x-height.
 */
function RateRow(props: {
  dot: string;
  label: string;
  note?: string | undefined;
  hint?: string | undefined;
  count: string;
  pct: string;
  pctColor: string;
}) {
  return (
    <div
      title={props.hint}
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 8,
        fontSize: 13,
        color: "var(--ms-muted)",
        padding: "7px 0",
        borderTop: "1px solid var(--ms-line)",
      }}
    >
      <span className="ms-dot xs" style={{ background: props.dot }} />
      <span
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "baseline",
          gap: "2px 8px",
        }}
      >
        {/* Cut only where the card is narrower than the label itself. */}
        <span className="ms-truncate">{props.label}</span>
        <span style={{ flex: "1 0 auto", display: "flex", alignItems: "baseline", gap: 8 }}>
          {props.note ? (
            <span className="ms-mono" style={{ fontSize: 10, color: "var(--ms-faint)" }}>
              {props.note}
            </span>
          ) : null}
          <span style={{ marginLeft: "auto", whiteSpace: "nowrap" }}>
            <span className="ms-digits" style={{ fontSize: 12.5, color: "var(--ms-faint)" }}>
              {props.count}
            </span>
            <span
              className="ms-digits"
              style={{ fontSize: 12.5, color: props.pctColor, marginLeft: 8 }}
            >
              {props.pct}
            </span>
          </span>
        </span>
      </span>
    </div>
  );
}

/**
 * Mirrors the loaded page: KPI card (3 figures + bar chart), then the rows of
 * two cards — same containers and type wrappers, 1lh bars for text lines
 * (the KPI figure line is 40px × 1.1 = 44px; a guessed bar height would
 * shift the cards when the numbers land).
 */
function MetricsSkeleton({ rows = [0, 1] }: { rows?: number[] }) {
  return (
    <>
      <div className="ms-kpi-card">
        <div className="ms-kpi-row" style={{ display: "flex", gap: 56, alignItems: "flex-start" }}>
          {[90, 110, 130].map((width) => (
            <div key={width}>
              <div className="ms-microlabel" style={{ display: "flex" }}>
                <Skeleton width={width} height="1lh" />
              </div>
              <div
                className="ms-digits"
                style={{ fontSize: "var(--ms-fs-kpi)", lineHeight: 1.1, display: "flex" }}
              >
                <Skeleton width={100} height="1lh" />
              </div>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 18, display: "flex" }}>
          <Skeleton width="100%" height={228} radius="var(--ms-r-input)" />
        </div>
      </div>
      {rows.map((row) => (
        <div key={row} className="ms-card-row" style={{ display: "flex", gap: 18, marginTop: 18 }}>
          {[0, 1].map((card) => (
            <div key={card} className="ms-kpi-card" style={{ flex: 1 }}>
              <div className="ms-microlabel" style={{ display: "flex" }}>
                <Skeleton width={110} height="1lh" />
              </div>
              <div
                className="ms-digits"
                style={{
                  fontSize: "var(--ms-fs-kpi)",
                  lineHeight: 1.1,
                  marginTop: 6,
                  display: "flex",
                }}
              >
                <Skeleton width={80} height="1lh" />
              </div>
              <div style={{ marginTop: 16, display: "flex" }}>
                <Skeleton width="100%" height={BAR_AREA} radius="var(--ms-r-input)" />
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  fontSize: 13,
                  padding: "7px 0",
                  borderTop: "1px solid var(--ms-line)",
                  marginTop: 12,
                }}
              >
                <Skeleton width={120} height="1lh" />
              </div>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

/** Mirrors the loaded score card: label row, hero digits line, 4-column footer. */
function AccountScoreSkeleton() {
  return (
    <div className="ms-kpi-card" style={{ marginTop: 18 }}>
      <div className="ms-microlabel" style={{ display: "flex" }}>
        <Skeleton width={110} height="1lh" />
      </div>
      <div
        className="ms-digits"
        style={{ fontSize: "var(--ms-fs-kpi)", lineHeight: 1.1, marginTop: 6, display: "flex" }}
      >
        <Skeleton width={110} height="1lh" />
      </div>
      <div
        className="ms-kpi-row ms-score-row"
        style={{
          display: "flex",
          gap: 56,
          marginTop: 16,
          paddingTop: 14,
          borderTop: "1px solid var(--ms-line)",
          alignItems: "flex-start",
        }}
      >
        {[0, 1, 2, 3].map((column) => (
          <div key={column}>
            <div className="ms-microlabel" style={{ display: "flex" }}>
              <Skeleton width={80} height="1lh" />
            </div>
            <div className="ms-digits" style={{ fontSize: 20, marginTop: 4, display: "flex" }}>
              <Skeleton width={44} height="1lh" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** `initial` is what the server knew at render, so the tabs are right from the first paint. */
export function MetricsView({ initial }: { initial: AllTime }) {
  const t = useTranslations("metrics");
  const common = useTranslations("common");
  const locale = useLocale();
  // The chart's risk line is drawn at a fixed height; its label carries the threshold the line stands for.
  const riskPct = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const trpc = useTRPC();
  // Days are the viewer's calendar days: the server sums hourly counters in
  // this zone, so the chart reads "today" wherever the viewer sits.
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dayLabel = (day: string) => formatDayUtc(day, locale);
  const guardrailRate = (
    rate: number | undefined,
    sends: number | undefined,
    format: Intl.NumberFormat,
  ) =>
    health.data === undefined
      ? "…"
      : sends !== undefined && sends > 0 && rate !== undefined
        ? format.format(rate)
        : "—";
  const ofSent = (count: number, sent: number) =>
    t("chart.ofSent", { count: fmt.format(count), sent: fmt.format(sent) });
  const [rangeParam, setRangeParam] = useUrlState("range", "15");
  // URL input — anything but a known range key falls back to the default.
  const days: Range = RANGES.find((r) => String(r) === rangeParam) ?? 15;
  const query = useQuery(
    trpc.metrics.window.queryOptions({ days, tz }, { placeholderData: keepPreviousData }),
  );
  // The tab strip holds its last value while another range loads; the cards under it don't.
  const latest = query.data;
  const data = query.isPlaceholderData ? undefined : latest;
  const allTime = latest ?? initial;
  const neverSent = allTime.allTimeSent === 0 && allTime.allTimeDelivered === 0;
  const [viewParam, setView] = useUrlState("view");
  const showViews = allTime.allTimeReceived > 0;
  const view = showViews ? oneOf(VIEWS, viewParam, neverSent ? "received" : "sent") : "sent";
  const sentOnly = { enabled: view === "sent" };
  // The headline of the two risk cards is the guardrail's own seven-day
  // rate — the number that warns and pauses — never the chart window's.
  const health = useQuery(trpc.metrics.health.queryOptions(undefined, sentOnly));
  const scoreQuery = useQuery(trpc.metrics.accountScore.queryOptions(undefined, sentOnly));
  const [scoreDetailsOpen, setScoreDetailsOpen] = useState(false);
  // Same glyph and trigger as the DNS tables' tooltip; here it opens the drawer.
  const detailsGlyph = (
    <button
      type="button"
      className="ms-tooltip-trigger"
      aria-label={t("score.details.title")}
      onClick={() => setScoreDetailsOpen(true)}
    >
      <CircleInfoGlyph />
    </button>
  );

  const fmt = new Intl.NumberFormat(locale);
  const pct1 = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const pct2 = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return (
    <>
      <PageHeader
        title={t("title")}
        actions={
          <Select
            value={String(days)}
            onChange={setRangeParam}
            ariaLabel={t(`range.${days}`)}
            options={RANGES.map((r) => ({ value: String(r), label: t(`range.${r}`) }))}
          />
        }
      />

      {showViews ? (
        <div
          className="ms-tabs bleed"
          role="tablist"
          aria-label={t("title")}
          style={{ marginBottom: 18 }}
        >
          {VIEWS.map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={view === key}
              className={view === key ? "active" : undefined}
              onClick={() => setView(key)}
            >
              {t(`view.${key}`)}
              {latest ? <span className="count">{fmt.format(latest.totals[key])}</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      {view === "received" ? (
        <ReceivedMetrics data={data} days={days} tz={tz} />
      ) : data === undefined ? (
        <MetricsSkeleton />
      ) : neverSent ? (
        <EmptyState area="metrics" headline={t("empty")} body={t.rich("emptyHint", codeRichTags)} />
      ) : (
        <>
          <div className="ms-kpi-card">
            <div
              className="ms-kpi-row"
              style={{ display: "flex", gap: 56, alignItems: "flex-start" }}
            >
              <KpiValue label={t("view.sent")}>
                <Odometer formatted={fmt.format(data.totals.sent)} />
              </KpiValue>
              <KpiValue label={t("kpi.deliverability")}>
                {data.totals.sent > 0 ? (
                  <Odometer formatted={pct1.format(data.totals.delivered / data.totals.sent)} />
                ) : (
                  "—"
                )}
              </KpiValue>
              <KpiValue label={t("kpi.allTimeDelivered")}>
                <Odometer formatted={fmt.format(data.allTimeDelivered)} />
              </KpiValue>
            </div>
            <div style={{ marginTop: 18 }}>
              <LineChart
                days={data.days.map((d) => d.day)}
                height={228}
                series={CHART_SERIES.map((s) => ({
                  ...s,
                  label: common(`status.${s.key}`),
                  // A timeline of when things happened, unlike the complaint card below.
                  note: s.key === "complained" ? t("chart.byArrival") : undefined,
                  values: data.days.map((d) => d[s.key]),
                }))}
                formatDay={dayLabel}
                formatValue={(value) => fmt.format(value)}
                partialNote={t("chart.soFar")}
              />
            </div>
          </div>

          {scoreQuery.data === undefined ? (
            <AccountScoreSkeleton />
          ) : (
            <div className="ms-kpi-card" style={{ marginTop: 18 }}>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "baseline",
                  gap: "2px 8px",
                }}
              >
                <div className="ms-microlabel">{t("score.title")}</div>
                <span
                  className="ms-mono"
                  style={{ fontSize: 10, color: "var(--ms-faint)", whiteSpace: "nowrap" }}
                >
                  {t("score.window")}
                </span>
              </div>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "baseline",
                  gap: "4px 10px",
                }}
              >
                <div
                  className="ms-digits"
                  style={{ fontSize: "var(--ms-fs-kpi)", lineHeight: 1.1, marginTop: 6 }}
                >
                  {scoreQuery.data.scoreTenths != null ? (
                    <Odometer formatted={formatScoreTenths(scoreQuery.data.scoreTenths, locale)} />
                  ) : (
                    "—"
                  )}
                </div>
                <span
                  className="ms-digits"
                  style={{ fontSize: 15, color: "var(--ms-muted)", whiteSpace: "nowrap" }}
                >
                  {t("score.outOfTen")}
                </span>
                {scoreQuery.data.band ? (
                  <span className={`ms-badge ms-badge-${BAND_TONE[scoreQuery.data.band]}`}>
                    {common(`band.${scoreQuery.data.band}`)}
                  </span>
                ) : null}
                {scoreQuery.data.guardrailStatus !== "ok" ? (
                  <span style={{ fontSize: 12.5, color: "var(--ms-warn)" }}>
                    {t("score.capped")}
                  </span>
                ) : null}
              </div>
              <div
                className="ms-kpi-row ms-score-row"
                style={{
                  display: "flex",
                  gap: 56,
                  marginTop: 16,
                  paddingTop: 14,
                  borderTop: "1px solid var(--ms-line)",
                  alignItems: "flex-start",
                }}
              >
                <div>
                  <div
                    className="ms-microlabel"
                    style={{ display: "flex", alignItems: "center", gap: 6 }}
                  >
                    {t("score.content")}
                    {detailsGlyph}
                  </div>
                  <div className="ms-digits" style={{ fontSize: 20, marginTop: 4 }}>
                    {scoreQuery.data.contentScoreTenths != null
                      ? formatScoreTenths(scoreQuery.data.contentScoreTenths, locale)
                      : "—"}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--ms-faint)", marginTop: 3 }}>
                    {t("score.contentLine")}
                  </div>
                </div>
                <div>
                  <div
                    className="ms-microlabel"
                    style={{ display: "flex", alignItems: "center", gap: 6 }}
                  >
                    {t("score.outcome")}
                    {detailsGlyph}
                  </div>
                  <div className="ms-digits" style={{ fontSize: 20, marginTop: 4 }}>
                    {scoreQuery.data.outcomeScoreTenths != null
                      ? formatScoreTenths(scoreQuery.data.outcomeScoreTenths, locale)
                      : "—"}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--ms-faint)", marginTop: 3 }}>
                    {scoreQuery.data.insufficientOutcomeData
                      ? t("score.insufficient")
                      : t("score.outcomeLine")}
                  </div>
                </div>
                <div>
                  <div className="ms-microlabel">{t("score.complaintRate")}</div>
                  <div className="ms-digits" style={{ fontSize: 20, marginTop: 4 }}>
                    {pct2.format(scoreQuery.data.complaintRate)}
                  </div>
                </div>
                <div>
                  <div className="ms-microlabel">{t("score.hardBounceRate")}</div>
                  <div className="ms-digits" style={{ fontSize: 20, marginTop: 4 }}>
                    {pct2.format(scoreQuery.data.hardBounceRate)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setScoreDetailsOpen(true)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  width: "100%",
                  marginTop: 16,
                  paddingTop: 12,
                  border: 0,
                  borderTop: "1px solid var(--ms-line)",
                  background: "none",
                  color: "var(--ms-muted)",
                  font: "inherit",
                  fontSize: "var(--ms-fs-label)",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span>{t("score.details.open")}</span>
                <span style={{ marginLeft: "auto", color: "var(--ms-faint)" }}>→</span>
              </button>
              <ScoreDetailsDrawer
                open={scoreDetailsOpen}
                onClose={() => setScoreDetailsOpen(false)}
              />
            </div>
          )}

          <div className="ms-card-row" style={{ display: "flex", gap: 18, marginTop: 18 }}>
            <RateCard
              label={t("bounce.title")}
              note={t("guardrail.window", { days: GUARDRAIL_WINDOW_DAYS })}
              headline={guardrailRate(health.data?.bounceRate, health.data?.sent, pct1)}
              risk={{
                label: t("chart.risk", { rate: riskPct.format(WARN_BOUNCE_RATE) }),
                lineTop: BOUNCE.lineTop,
              }}
              color="var(--ms-danger)"
              partialNote={t("chart.soFar")}
              bars={rateBars(
                data.days.map((d) => ({ day: d.day, count: d.hardBounced, sent: d.sent })),
                BOUNCE,
                pct2,
                ofSent,
                (count) => t("bounce.noSends", { count }),
                dayLabel,
                data.today,
              )}
              rowLabel={t("bounce.bounced")}
              rowCount={fmt.format(data.totals.hardBounced)}
              rowPct={
                data.totals.sent > 0 ? pct2.format(data.totals.hardBounced / data.totals.sent) : "—"
              }
              secondary={
                data.liftedHardBounced > 0
                  ? {
                      label: t("bounce.lifted"),
                      note: t("bounce.notCounted"),
                      hint: t("bounce.liftedHint"),
                      count: fmt.format(data.liftedHardBounced),
                      pct:
                        data.totals.sent > 0
                          ? pct1.format(data.liftedHardBounced / data.totals.sent)
                          : "—",
                    }
                  : undefined
              }
            />
            {/* Complaints about each UTC day's mail over its sends that could draw one, as the guardrail counts them. */}
            <RateCard
              label={t("complaint.title")}
              note={t("complaint.window", { days: GUARDRAIL_WINDOW_DAYS })}
              headline={guardrailRate(health.data?.complaintRate, health.data?.complaintSent, pct2)}
              risk={{
                label: t("chart.risk", { rate: riskPct.format(WARN_COMPLAINT_RATE) }),
                lineTop: COMPLAINT.lineTop,
              }}
              color="var(--ms-warn)"
              partialNote={t("complaint.collecting")}
              bars={rateBars(
                data.complaints.days.map((d) => ({
                  day: d.day,
                  count: d.complained,
                  sent: d.complaintSent,
                })),
                COMPLAINT,
                pct2,
                (count, sent) =>
                  t("complaint.ofReportable", { count: fmt.format(count), sent: fmt.format(sent) }),
                (count) => t("complaint.noReportable", { count }),
                dayLabel,
                data.complaints.days.at(-COMPLAINT_COLLECTING_DAYS)?.day ?? data.complaints.today,
              )}
              rowLabel={t("complaint.complained")}
              rowCount={fmt.format(data.complaints.complained)}
              rowPct={
                data.complaints.complaintSent > 0
                  ? pct2.format(data.complaints.complained / data.complaints.complaintSent)
                  : "—"
              }
              secondary={
                data.complaints.sent > data.complaints.complaintSent
                  ? {
                      label: t("complaint.noReports"),
                      note: t("complaint.notCounted"),
                      hint: t("complaint.noReportsHint"),
                      count: fmt.format(data.complaints.sent - data.complaints.complaintSent),
                      pct: pct1.format(
                        (data.complaints.sent - data.complaints.complaintSent) /
                          data.complaints.sent,
                      ),
                    }
                  : undefined
              }
            />
          </div>

          <div className="ms-card-row" style={{ display: "flex", gap: 18, marginTop: 18 }}>
            <RateCard
              label={t("open.title")}
              note={t("engagement.denominator")}
              headline={
                data.totals.delivered > 0
                  ? pct1.format(data.totals.opened / data.totals.delivered)
                  : "—"
              }
              color="var(--ms-info)"
              partialNote={t("chart.soFar")}
              bars={engagementBars(data.days, (d) => d.opened, pct1, fmt, dayLabel, data.today)}
              rowLabel={t("open.opened")}
              secondary={
                data.totals.prefetched > 0
                  ? {
                      label: t("open.prefetched"),
                      note: t("open.notCounted"),
                      hint: t("open.prefetchedHint"),
                      count: fmt.format(data.totals.prefetched),
                      pct:
                        data.totals.delivered > 0
                          ? pct1.format(data.totals.prefetched / data.totals.delivered)
                          : "—",
                    }
                  : undefined
              }
              rowCount={fmt.format(data.totals.opened)}
              rowPct={
                data.totals.delivered > 0
                  ? pct1.format(data.totals.opened / data.totals.delivered)
                  : "—"
              }
            />
            <RateCard
              label={t("click.title")}
              note={t("engagement.denominator")}
              headline={
                data.totals.delivered > 0
                  ? pct1.format(data.totals.clicked / data.totals.delivered)
                  : "—"
              }
              color="var(--ms-info)"
              partialNote={t("chart.soFar")}
              bars={engagementBars(data.days, (d) => d.clicked, pct1, fmt, dayLabel, data.today)}
              rowLabel={t("click.clicked")}
              rowCount={fmt.format(data.totals.clicked)}
              rowPct={
                data.totals.delivered > 0
                  ? pct1.format(data.totals.clicked / data.totals.delivered)
                  : "—"
              }
            />
          </div>
        </>
      )}
    </>
  );
}

const NO_INTAKE: MetricsOutput["received"] = {
  heldByDay: {},
  held: 0,
  reasons: [],
  released: 0,
  topInboxes: [],
  heldApplies: false,
};

/**
 * Mail coming in: how much, how much of it was held, and where it lands. None
 * of the sending rates apply to it, so none of them show here.
 */
function ReceivedMetrics({
  data,
  days,
  tz,
}: {
  data: MetricsOutput["window"] | undefined;
  days: Range;
  tz: string;
}) {
  const t = useTranslations("metrics");
  const inboxes = useTranslations("inboxes");
  const locale = useLocale();
  const trpc = useTRPC();
  const intake = useQuery(trpc.metrics.received.queryOptions({ days, tz }));
  if (data === undefined || intake.isPending) return <MetricsSkeleton rows={[0]} />;

  const fmt = new Intl.NumberFormat(locale);
  const pct1 = new Intl.NumberFormat(locale, {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const dayLabel = (day: string) => formatDayUtc(day, locale);
  // A failed read leaves its cards out; the window's own counts still show.
  const { heldByDay, held, heldApplies, reasons, released, topInboxes } = intake.data ?? NO_INTAKE;
  const { received } = data.totals;
  const heldShare = received > 0 ? pct1.format(held / received) : "—";
  const heldOn = (day: string) => heldByDay[day] ?? 0;
  const heldPeak = Math.max(1, ...Object.values(heldByDay));
  const topReceived = topInboxes[0]?.received ?? 1;
  const seeAll = (
    <Link
      href="/inboxes/received"
      style={{
        display: "flex",
        marginTop: 8,
        paddingTop: 12,
        borderTop: "1px solid var(--ms-line)",
        color: "var(--ms-muted)",
        fontSize: "var(--ms-fs-label)",
        textDecoration: "none",
      }}
    >
      <span>{t("received.all")}</span>
      <span style={{ marginLeft: "auto", color: "var(--ms-faint)" }}>→</span>
    </Link>
  );

  return (
    <>
      <div className="ms-kpi-card">
        <div className="ms-kpi-row" style={{ display: "flex", gap: 56, alignItems: "flex-start" }}>
          <KpiValue label={t("view.received")}>
            <Odometer formatted={fmt.format(received)} />
          </KpiValue>
          {heldApplies ? (
            <KpiValue label={t("received.held")}>
              <Odometer formatted={fmt.format(held)} />
            </KpiValue>
          ) : null}
          <KpiValue label={t("received.allTime")}>
            <Odometer formatted={fmt.format(data.allTimeReceived)} />
          </KpiValue>
        </div>
        <div style={{ marginTop: 18 }}>
          <LineChart
            days={data.days.map((d) => d.day)}
            height={228}
            series={[
              {
                key: "received",
                label: t("view.received"),
                color: RECEIVED_COLOR,
                area: true,
                values: data.days.map((d) => d.received),
              },
              ...(heldApplies
                ? [
                    {
                      key: "held",
                      label: t("received.held"),
                      color: HELD_COLOR,
                      values: data.days.map((d) => heldOn(d.day)),
                    },
                  ]
                : []),
            ]}
            formatDay={dayLabel}
            formatValue={(value) => fmt.format(value)}
            partialNote={t("chart.soFar")}
          />
        </div>
        {/* Mail that reached no inbox (a catch-all's) has no Top inboxes card to carry the link. */}
        {topInboxes.length === 0 ? seeAll : null}
      </div>

      <div className="ms-card-row" style={{ display: "flex", gap: 18, marginTop: 18 }}>
        {topInboxes.length > 0 ? (
          <div
            className="ms-kpi-card"
            style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}
          >
            <div
              style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 8px" }}
            >
              <div className="ms-microlabel">{t("received.top")}</div>
              <span
                className="ms-mono"
                style={{ fontSize: 10, color: "var(--ms-faint)", whiteSpace: "nowrap" }}
              >
                {t("guardrail.window", { days })}
              </span>
            </div>
            <div style={{ marginTop: 14, flex: 1 }}>
              {topInboxes.map((inbox) => (
                <div
                  key={inbox.id}
                  style={{ padding: "9px 0", borderTop: "1px solid var(--ms-line)" }}
                >
                  <div style={{ display: "flex", alignItems: "baseline", gap: 12 }}>
                    <Link
                      className="ms-mono ms-truncate"
                      href={`/inboxes/${inbox.id}`}
                      title={inbox.address}
                      style={{
                        flex: 1,
                        fontSize: 12.5,
                        color: "var(--ms-bone)",
                        textDecoration: "none",
                      }}
                    >
                      {inbox.address}
                    </Link>
                    <span className="ms-digits" style={{ fontSize: 12.5, color: "var(--ms-bone)" }}>
                      {fmt.format(inbox.received)}
                    </span>
                  </div>
                  <div
                    style={{
                      height: 3,
                      marginTop: 7,
                      borderRadius: 2,
                      background: "var(--ms-inset)",
                    }}
                  >
                    <div
                      style={{
                        width: `${(inbox.received / topReceived) * 100}%`,
                        height: 3,
                        borderRadius: 2,
                        background: RECEIVED_COLOR,
                        opacity: 0.85,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
            {seeAll}
          </div>
        ) : null}
        {heldApplies ? (
          <RateCard
            label={t("received.held")}
            note={t("received.heldNote")}
            headline={heldShare}
            color={HELD_COLOR}
            partialNote={t("chart.soFar")}
            bars={data.days.map((d) => ({
              day: d.day,
              height: Math.round((heldOn(d.day) / heldPeak) * BAR_AREA),
              dayLabel: dayLabel(d.day),
              detail: t("received.ofReceived", {
                count: fmt.format(heldOn(d.day)),
                received: fmt.format(d.received),
              }),
              partial: d.day === data.today,
            }))}
            rowLabel={t("received.heldRow")}
            rowCount={fmt.format(held)}
            rowPct={heldShare}
          >
            {held === 0 ? (
              <p
                style={{
                  margin: 0,
                  padding: "9px 0 0",
                  borderTop: "1px solid var(--ms-line)",
                  fontSize: 13,
                  color: "var(--ms-muted)",
                }}
              >
                {t("received.noneHeld")}
              </p>
            ) : (
              <>
                {reasons.map(({ reason, count }) => (
                  <RateRow
                    key={reason}
                    dot="var(--ms-faint)"
                    label={capitalize(inboxes(`qr.${reason}`))}
                    count=""
                    pct={fmt.format(count)}
                    pctColor="var(--ms-muted)"
                  />
                ))}
                <RateRow
                  dot={RECEIVED_COLOR}
                  label={t("received.released")}
                  count=""
                  pct={fmt.format(released)}
                  pctColor="var(--ms-muted)"
                />
              </>
            )}
          </RateCard>
        ) : null}
      </div>
    </>
  );
}
