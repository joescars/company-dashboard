import type { ReactNode } from 'react';

import type {
  AdSensePayload,
  HistoryResponse,
  SourcesSummary,
  SummaryItem,
} from '../lib/api.js';
import { money } from '../lib/format.js';

export interface TrafficQualityItem {
  label: string;
  value: string;
  hint?: string;
}

export interface RevenuePaceStripProps {
  summaryItems: SummaryItem[];
  monthSummary: SourcesSummary['month'];
  paceBaseline: 'yesterday' | '7d';
  onBaselineChange: (next: 'yesterday' | '7d') => void;
  trafficQuality: TrafficQualityItem[] | null;
  adsenseData: AdSensePayload | null;
  history: HistoryResponse | null;
  projectedTooltip?: string;
  renderPaceCookie: (item: SummaryItem) => ReactNode;
}

function PaceDeltaPill({ item }: { item: SummaryItem }) {
  if (!item.pace) return null;
  const arrow =
    item.pace.direction === 'up' ? '↑ ' : item.pace.direction === 'down' ? '↓ ' : '';
  const pct = item.pace.deltaText.replace(/^[▲▼↑↓+\-\s]+/, '').trim() || item.pace.deltaText;
  return (
    <span
      className="pace-pill"
      data-direction={item.pace.direction}
      title={item.pace.tooltip ?? undefined}
    >
      {arrow}
      {pct}
    </span>
  );
}

function MtdRevenueBars({
  bars,
  currency,
}: {
  bars: { date: string; value: number; isLatest: boolean }[];
  currency: string;
}) {
  if (bars.length < 2) return null;
  const max = Math.max(...bars.map((b) => b.value), 0.01);
  return (
    <div className="revenue-ribbon__bars" aria-label="Daily revenue this month">
      <div className="revenue-ribbon__bars-track">
        {bars.map((bar) => {
          const pct = Math.max(8, Math.round((bar.value / max) * 100));
          return (
            <div
              key={bar.date}
              className="revenue-ribbon__bar-col"
              title={`${bar.date}: ${money(bar.value, currency)}`}
            >
              <div
                className="revenue-ribbon__bar-fill"
                data-latest={bar.isLatest ? 'true' : undefined}
                style={{ height: `${pct}%` }}
              />
            </div>
          );
        })}
      </div>
      <div className="revenue-ribbon__bars-caption">
        <span>{bars[0].date.slice(5)}</span>
        <span>Daily MTD revenue</span>
        <span>{bars[bars.length - 1].date.slice(5)}</span>
      </div>
    </div>
  );
}

/**
 * Two-tier summary strip ("Month vs. Today"):
 * - Top tier: Monthly revenue ribbon (Revenue MTD hero, Net MTD pill, month
 *   progress + Est. EOM, daily MTD revenue bar chart, Today's revenue, Daily avg / RPM).
 * - Bottom tier: Today's traffic pace with M3 Expressive pace cookie badges.
 * - Inline quality rail underneath when traffic quality metrics are available.
 */
export function RevenuePaceStrip({
  summaryItems,
  monthSummary,
  paceBaseline,
  onBaselineChange,
  trafficQuality,
  adsenseData,
  history,
  projectedTooltip,
  renderPaceCookie,
}: RevenuePaceStripProps) {
  const revenueItem = summaryItems.find((item) => item.key === 'adRevenue') ?? null;
  const trafficItems = summaryItems.filter((item) => item.key !== 'adRevenue');
  const baselineShortLabel = paceBaseline === '7d' ? 'same time 7d ago' : 'same time yest.';

  const mtdSec = adsenseData?.sections?.mtd?.ok ? adsenseData.sections.mtd : null;
  const dailySec = adsenseData?.sections?.daily?.ok ? adsenseData.sections.daily : null;
  const sumSec = adsenseData?.sections?.summary?.ok ? adsenseData.sections.summary : null;

  const currency = mtdSec?.currency ?? dailySec?.currency ?? sumSec?.currency ?? 'USD';
  const mtdNumber =
    typeof mtdSec?.estimatedEarnings === 'number' ? mtdSec.estimatedEarnings : null;

  const hasRevenueData = Boolean(revenueItem || mtdNumber !== null || monthSummary.net);
  const mtdDisplay =
    revenueItem?.mtd?.value ?? (mtdNumber !== null ? money(mtdNumber, currency) : '—');
  const todayDisplay = revenueItem?.value ?? '—';

  const rawAdRows = dailySec?.rows ?? dailySec?.days ?? [];
  const todayIso = dailySec?.todayDate ?? new Date().toISOString().slice(0, 10);
  const monthPrefix = todayIso.slice(0, 7);

  const completedAdRows = rawAdRows
    .filter(
      (row) =>
        row.date < todayIso &&
        typeof row.estimatedEarnings === 'number' &&
        Number.isFinite(row.estimatedEarnings),
    )
    .map((row) => ({ date: row.date, value: row.estimatedEarnings as number }));

  const historyCompletedRows = (history?.series ?? [])
    .filter(
      (pt) =>
        pt.date < todayIso &&
        typeof pt.adRevenue === 'number' &&
        Number.isFinite(pt.adRevenue),
    )
    .map((pt) => ({ date: pt.date, value: pt.adRevenue as number }));

  const completedRevenueRows =
    completedAdRows.length >= 7 || completedAdRows.length >= historyCompletedRows.length
      ? completedAdRows
      : historyCompletedRows;

  completedRevenueRows.sort((a, b) => a.date.localeCompare(b.date));
  const trailing7Days = completedRevenueRows.slice(-7);

  let dailyAvgDisplay: string | null = null;
  let dailyAvgLabel = 'Daily avg';
  let dailyAvgFallbackHint = `${monthSummary.dayOfMonth}d avg`;
  let dailyAvgTooltip: string | undefined;

  if (trailing7Days.length > 0) {
    const sum = trailing7Days.reduce((acc, row) => acc + row.value, 0);
    dailyAvgDisplay = money(sum / trailing7Days.length, currency);
    dailyAvgLabel = `Daily avg (${trailing7Days.length}d)`;
    dailyAvgFallbackHint = `Last ${trailing7Days.length}d`;
    const firstDate = trailing7Days[0].date;
    const lastDate = trailing7Days[trailing7Days.length - 1].date;
    dailyAvgTooltip =
      trailing7Days.length === 1
        ? `Daily average from ${firstDate}`
        : `${trailing7Days.length}-day daily average (${firstDate} – ${lastDate})`;
  } else if (mtdNumber !== null && monthSummary.dayOfMonth > 0) {
    dailyAvgDisplay = money(mtdNumber / monthSummary.dayOfMonth, currency);
  }

  const eomNumber = monthSummary.projected?.adRevenue ?? null;
  const eomDisplay = eomNumber !== null ? money(eomNumber, currency) : null;

  const mtdRpmNumber =
    typeof mtdSec?.rpm === 'number'
      ? mtdSec.rpm
      : typeof sumSec?.rpm === 'number'
        ? sumSec.rpm
        : null;
  const mtdRpmDisplay = mtdRpmNumber !== null ? money(mtdRpmNumber, currency) : null;

  let bars: { date: string; value: number }[] = rawAdRows
    .filter(
      (row) =>
        row.date.startsWith(monthPrefix) &&
        typeof row.estimatedEarnings === 'number' &&
        Number.isFinite(row.estimatedEarnings),
    )
    .map((row) => ({ date: row.date, value: row.estimatedEarnings as number }));

  if (bars.length < 3 && history?.series?.length) {
    bars = history.series
      .filter(
        (pt) =>
          pt.date.startsWith(monthPrefix) &&
          typeof pt.adRevenue === 'number' &&
          Number.isFinite(pt.adRevenue),
      )
      .map((pt) => ({ date: pt.date, value: pt.adRevenue as number }));
  }

  bars.sort((a, b) => a.date.localeCompare(b.date));
  const dailyBars = bars.map((bar, idx) => ({
    ...bar,
    isLatest: idx === bars.length - 1,
  }));

  const formatCompactHint = (item: SummaryItem): string | null => {
    if (item.pace) {
      return `${item.pace.yesterdayValue} ${baselineShortLabel}${
        item.hint ? ` · ${item.hint.replace(' full yesterday', ' yest.')}` : ''
      }`;
    }
    return item.hint || null;
  };

  return (
    <div className="revenue-pace-wrap">
      <section className="revenue-pace" aria-label="Monthly revenue and today's pace summary">
        {hasRevenueData ? (
          <div className="revenue-ribbon">
            <div className="revenue-ribbon__mtd">
              <span className="revenue-ribbon__title">{monthSummary.label} Revenue MTD</span>
              <div className="revenue-ribbon__hero-line">
                <span
                  className="revenue-ribbon__hero"
                  title={revenueItem?.mtd?.tooltip ?? undefined}
                >
                  {mtdDisplay}
                </span>
                {monthSummary.net ? (
                  <span
                    className="revenue-ribbon__net-pill"
                    data-negative={monthSummary.net.negative ? 'true' : undefined}
                    title={monthSummary.net.tooltip ?? monthSummary.net.breakdown}
                  >
                    Net {monthSummary.net.value}
                  </span>
                ) : null}
              </div>
              <div className="revenue-ribbon__month-track">
                <span className="revenue-ribbon__month-text">
                  Day {monthSummary.dayOfMonth}/{monthSummary.daysInMonth} ({monthSummary.pct}%)
                </span>
                <div
                  className="unified-strip__mini-bar"
                  role="progressbar"
                  aria-label={`Month progress ${monthSummary.pct}%`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={monthSummary.pct}
                >
                  <div
                    className="unified-strip__mini-fill"
                    style={{ width: `${monthSummary.pct}%` }}
                  />
                </div>
                {eomDisplay ? (
                  <span className="revenue-ribbon__month-text" title={projectedTooltip}>
                    Est. EOM <strong>{eomDisplay}</strong>
                  </span>
                ) : null}
              </div>
            </div>

            <MtdRevenueBars bars={dailyBars} currency={currency} />

            <div className="revenue-ribbon__vitals">
              {revenueItem ? (
                <div className="revenue-ribbon__vital">
                  <span className="revenue-ribbon__vital-label">Ad rev today</span>
                  <div className="revenue-ribbon__vital-row">
                    <span className="revenue-ribbon__vital-val">{todayDisplay}</span>
                    <PaceDeltaPill item={revenueItem} />
                  </div>
                  {formatCompactHint(revenueItem) ? (
                    <span
                      className="revenue-ribbon__vital-hint"
                      title={revenueItem.pace?.tooltip ?? undefined}
                    >
                      {formatCompactHint(revenueItem)}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {dailyAvgDisplay ? (
                <div className="revenue-ribbon__vital" title={dailyAvgTooltip}>
                  <span className="revenue-ribbon__vital-label">{dailyAvgLabel}</span>
                  <span className="revenue-ribbon__vital-val">{dailyAvgDisplay}</span>
                  <span className="revenue-ribbon__vital-hint">
                    {mtdRpmDisplay ? `${mtdRpmDisplay} RPM` : dailyAvgFallbackHint}
                  </span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {trafficItems.length > 0 ? (
          <>
            <div className="pace-pulse__head">
              <div className="pace-pulse__head-left">
                <span className="unified-strip__header-label">Today&apos;s traffic pace</span>
                {!hasRevenueData ? (
                  <span className="revenue-ribbon__month-text">
                    · {monthSummary.label} (Day {monthSummary.dayOfMonth}/{monthSummary.daysInMonth})
                  </span>
                ) : null}
              </div>
              <div className="baseline-toggle" role="group" aria-label="Pace comparison baseline">
                <button
                  type="button"
                  className="baseline-toggle__btn"
                  data-active={paceBaseline === 'yesterday' ? 'true' : undefined}
                  aria-pressed={paceBaseline === 'yesterday'}
                  onClick={() => onBaselineChange('yesterday')}
                >
                  vs. Yesterday
                </button>
                <button
                  type="button"
                  className="baseline-toggle__btn"
                  data-active={paceBaseline === '7d' ? 'true' : undefined}
                  aria-pressed={paceBaseline === '7d'}
                  onClick={() => onBaselineChange('7d')}
                >
                  vs. 7d ago
                </button>
              </div>
            </div>

            <div className="pace-pulse__grid">
              {trafficItems.map((item) => {
                const hint = formatCompactHint(item);
                const shortMtdLabel = item.mtd
                  ? item.mtd.label.replace(/\s*\(\d+d\)$/, '')
                  : null;
                return (
                  <div className="pace-pulse__cell" key={item.key}>
                    {item.pace ? renderPaceCookie(item) : null}
                    <div className="summary-strip__body">
                      <span className="summary-strip__label">{item.fullLabel}</span>
                      <span className="summary-strip__value">{item.value}</span>
                      {hint ? (
                        <span
                          className="summary-strip__hint"
                          title={item.pace?.tooltip ?? undefined}
                        >
                          {hint}
                        </span>
                      ) : null}
                    </div>
                    {item.mtd ? (
                      <div
                        className="unified-strip__mtd-col"
                        title={item.mtd.tooltip ?? item.mtd.label}
                      >
                        <span className="unified-strip__mtd-val" data-tone={item.mtd.tone}>
                          {item.mtd.value}
                        </span>
                        <span className="unified-strip__mtd-label">{shortMtdLabel}</span>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </>
        ) : null}
      </section>

      {trafficQuality && trafficQuality.length > 0 ? (
        <section className="quality-rail" aria-label="Traffic quality correlation">
          <span className="traffic-quality__title">Traffic quality</span>
          <div className="traffic-quality__items">
            {trafficQuality.map((item) => (
              <div className="traffic-quality__item" key={item.label} title={item.hint}>
                <span className="traffic-quality__label">{item.label}</span>
                <span className="traffic-quality__value">{item.value}</span>
                {item.hint ? <span className="traffic-quality__hint">{item.hint}</span> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
