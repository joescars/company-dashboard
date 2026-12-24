import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type AdSensePayload,
  type AzurePayload,
  type CloudflarePayload,
  type Ga4Payload,
  type HistoryPoint,
  type HistoryResponse,
  type OpenRouterPayload,
  type PublicConfig,
  type SearchConsolePayload,
  type SimpleAnalyticsPayload,
  type SourceEnvelope,
  type SourceKey,
  fetchHistory,
  fetchSource,
  refreshSource,
} from '../lib/api.js';
import {
  count,
  dateTime,
  money,
  num,
  percentFromRatio,
  position,
  relativeTime,
} from '../lib/format.js';
import { type HeaderRefreshAction } from '../components/AppShell.js';
import { ErrorBoundary } from '../components/ErrorBoundary.js';
import { SourceCard, type CardStatus } from '../components/SourceCard.js';
import {
  AdSensePanel,
  AzurePanel,
  CloudflarePanel,
  Ga4Panel,
  OpenRouterPanel,
  SearchConsolePanel,
  SimpleAnalyticsPanel,
} from '../components/SourcePanels.js';

/**
 * The overview page.
 *
 * Rules this page follows:
 * - A source that is not configured is *not shown*. The dashboard is a summary,
 *   not a configuration checklist.
 * - A source that is configured but has never been fetched shows "Not fetched"
 *   with a Refresh action — never a fake zero.
 * - A partially-failed fetch shows the sections that worked and names the ones
 *   that didn't. One broken API must not blank the whole tile.
 */

type SourceState = {
  status: 'loading' | 'ready' | 'unavailable';
  envelope?: SourceEnvelope<unknown>;
  refreshing?: boolean;
  error?: string;
};

const SOURCE_ORDER: { key: SourceKey; title: string }[] = [
  { key: 'ga4', title: 'Site traffic' },
  { key: 'searchConsole', title: 'Search performance' },
  { key: 'adsense', title: 'Ad revenue' },
  { key: 'azure', title: 'AI spend (Azure)' },
  { key: 'openrouter', title: 'AI spend (OpenRouter)' },
  { key: 'simpleAnalytics', title: 'Simple Analytics' },
  { key: 'cloudflare', title: 'Cloudflare' },
];

const AUTO_REFRESH_MS = 10 * 60 * 1000;
const PACE_BASELINE_STORAGE_KEY = 'dashboard.paceBaseline';

type PaceBaseline = 'yesterday' | '7d';
type HistoryDays = 30 | 90 | 365;

function readInitialPaceBaseline(): PaceBaseline {
  try {
    const saved = window.localStorage.getItem(PACE_BASELINE_STORAGE_KEY);
    return saved === '7d' ? '7d' : 'yesterday';
  } catch {
    return 'yesterday';
  }
}

export function Dashboard({
  config,
  csrfToken,
  onRefreshActionChange,
}: {
  config: PublicConfig;
  csrfToken: string;
  onRefreshActionChange?: (action: HeaderRefreshAction | null) => void;
}) {
  const [states, setStates] = useState<Record<string, SourceState>>({});
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [paceBaseline, setPaceBaseline] = useState<PaceBaseline>(readInitialPaceBaseline);
  const [historyDays, setHistoryDays] = useState<HistoryDays>(90);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [trendsExpanded, setTrendsExpanded] = useState(false);
  const [hasLongHistory, setHasLongHistory] = useState(false);
  const mounted = useRef(true);
  const refreshingRef = useRef(false);

  const handleBaselineChange = useCallback((next: PaceBaseline) => {
    setPaceBaseline(next);
    try {
      window.localStorage.setItem(PACE_BASELINE_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota or private-mode errors.
    }
  }, []);

  const enabledSources = useMemo(
    () => SOURCE_ORDER.filter((source) => config.sources?.[source.key]?.enabled),
    [config],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Initial read is local-only: it returns the most recent stored snapshot and
  // never calls a provider, so opening the page costs nothing upstream.
  useEffect(() => {
    if (enabledSources.length === 0) return;
    let cancelled = false;

    for (const { key } of enabledSources) {
      setStates((previous) => ({ ...previous, [key]: { status: 'loading' } }));
      fetchSource(key)
        .then((envelope) => {
          if (cancelled) return;
          setStates((previous) => ({
            ...previous,
            [key]: { status: 'ready', envelope: envelope as SourceEnvelope<unknown> },
          }));
        })
        .catch((error: Error) => {
          if (cancelled) return;
          setStates((previous) => ({
            ...previous,
            [key]: { status: 'unavailable', error: error.message },
          }));
        });
    }

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledSources.map((source) => source.key).join(',')]);

  useEffect(() => {
    if (enabledSources.length === 0) return;
    let cancelled = false;
    fetchHistory(historyDays)
      .then((res) => {
        if (cancelled) return;
        setHistory(res);
        if (res.series.length >= 7) {
          setHasLongHistory(true);
        }
      })
      .catch(() => {
        // Long-range trends are progressive enhancement; fail silently.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historyDays, enabledSources.map((source) => source.key).join(',')]);

  const refreshOne = useCallback(
    async (key: SourceKey) => {
      setStates((previous) => ({
        ...previous,
        [key]: { ...(previous[key] ?? { status: 'ready' }), refreshing: true, error: undefined },
      }));
      try {
        const result = await refreshSource(key, csrfToken);
        if (!mounted.current) return;
        setStates((previous) => {
          const prevEnvelope = previous[key]?.envelope;
          // On a failed refresh (502), preserve the last cached good snapshot
          // if we already had one on screen so a transient API error doesn't
          // wipe out previously loaded metrics.
          const keepPreviousData = !result.ok && Boolean(prevEnvelope?.data);
          const nextData = keepPreviousData ? prevEnvelope!.data : result.data;
          const nextFetchedAt = keepPreviousData
            ? prevEnvelope!.fetchedAt
            : result.fetchedAt;
          const nextSnapshot = keepPreviousData
            ? prevEnvelope!.snapshot
            : result.data && result.fetchedAt
              ? { id: result.snapshotId ?? 0, fetchedAt: result.fetchedAt, payload: result.data }
              : null;

          return {
            ...previous,
            [key]: {
              status: 'ready',
              refreshing: false,
              error: result.ok ? undefined : (result.message ?? undefined),
              envelope: {
                source: key,
                enabled: true,
                health: result.health,
                snapshot: nextSnapshot,
                data: nextData,
                fetchedAt: nextFetchedAt,
                sameTimeYesterday: keepPreviousData
                  ? (prevEnvelope!.sameTimeYesterday ?? null)
                  : (result.sameTimeYesterday ?? null),
                sameTimeLastWeek: keepPreviousData
                  ? (prevEnvelope!.sameTimeLastWeek ?? null)
                  : (result.sameTimeLastWeek ?? null),
              } as SourceEnvelope<unknown>,
            },
          };
        });
      } catch (error) {
        if (!mounted.current) return;
        setStates((previous) => ({
          ...previous,
          [key]: {
            ...(previous[key] ?? { status: 'ready' }),
            refreshing: false,
            error: (error as Error).message,
          },
        }));
      }
    },
    [csrfToken],
  );

  const refreshAll = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshingAll(true);
    try {
      // Sequential on purpose: these are rate-limited third-party APIs, and a
      // burst of parallel calls is the fastest way to get throttled.
      for (const { key } of enabledSources) {
        await refreshOne(key);
      }
    } finally {
      refreshingRef.current = false;
      if (mounted.current) setRefreshingAll(false);
    }
  }, [enabledSources, refreshOne]);

  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;

  useEffect(() => {
    if (enabledSources.length === 0) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshAllRef.current();
      }
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledSources.map((source) => source.key).join(',')]);

  const newestFetch = useMemo(() => {
    const stamps = Object.values(states)
      .map((state) => state.envelope?.fetchedAt)
      .filter((value): value is string => Boolean(value));
    if (stamps.length === 0) return null;
    return stamps.sort().at(-1) ?? null;
  }, [states]);

  const lastUpdatedText = newestFetch
    ? `Last updated ${relativeTime(newestFetch)}`
    : 'No data fetched yet';

  useEffect(() => {
    if (!onRefreshActionChange) return;
    if (enabledSources.length === 0) {
      onRefreshActionChange(null);
      return;
    }
    onRefreshActionChange({
      onRefresh: refreshAll,
      refreshing: refreshingAll,
      lastUpdated: lastUpdatedText,
      lastUpdatedTitle: newestFetch,
    });
  }, [
    enabledSources.length,
    lastUpdatedText,
    newestFetch,
    onRefreshActionChange,
    refreshAll,
    refreshingAll,
  ]);

  useEffect(() => {
    return () => {
      onRefreshActionChange?.(null);
    };
  }, [onRefreshActionChange]);

  const monthMtd = useMemo(() => buildMonthMtd(states), [states]);
  const summary = useMemo(
    () => buildSummary(states, monthMtd, paceBaseline),
    [states, monthMtd, paceBaseline],
  );
  const trafficQuality = useMemo(
    () => buildTrafficQuality(config, states),
    [config, states],
  );
  const baselineShortLabel = paceBaseline === '7d' ? 'same time 7d ago' : 'same time yest.';

  return (
    <div className="dashboard">

      {summary.length > 0 ? (
        <section className="unified-strip" aria-label="Today and current month summary">
          <div className="unified-strip__header">
            <span className="unified-strip__header-label">Today&apos;s pace</span>
            <div className="baseline-toggle" role="group" aria-label="Pace comparison baseline">
              <button
                type="button"
                className="baseline-toggle__btn"
                data-active={paceBaseline === 'yesterday' ? 'true' : undefined}
                aria-pressed={paceBaseline === 'yesterday'}
                onClick={() => handleBaselineChange('yesterday')}
              >
                vs. Yesterday
              </button>
              <button
                type="button"
                className="baseline-toggle__btn"
                data-active={paceBaseline === '7d' ? 'true' : undefined}
                aria-pressed={paceBaseline === '7d'}
                onClick={() => handleBaselineChange('7d')}
              >
                vs. 7d ago
              </button>
            </div>
          </div>

          <div className="unified-strip__daily">
            {summary.map((item) => (
              <div className="unified-strip__cell" key={item.label}>
                <div className="unified-strip__today">
                  {item.progress ? (
                    <ProgressRing
                      ratio={item.progress.ratio}
                      label={`${item.label}: ${item.progress.text}`}
                      text={item.progress.text}
                      markerRatio={item.pace?.markerRatio}
                      markerTitle={item.pace?.tooltip}
                    />
                  ) : null}
                  <div className="summary-strip__body">
                    <span className="summary-strip__label">{item.label}</span>
                    <div className="summary-strip__value-row">
                      <span className="summary-strip__value">{item.value}</span>
                      {item.pace ? (
                        <span
                          className="pace-pill"
                          data-direction={item.pace.direction}
                          title={item.pace.tooltip}
                        >
                          {item.pace.deltaText}
                        </span>
                      ) : null}
                    </div>
                    {item.pace ? (
                      <>
                        <span className="summary-strip__hint" title={item.pace.tooltip}>
                          {item.pace.yesterdayValue} {baselineShortLabel}
                        </span>
                        <span className="summary-strip__subhint">{item.hint}</span>
                      </>
                    ) : (
                      <span className="summary-strip__hint">{item.hint}</span>
                    )}
                  </div>
                </div>

                {item.mtd ? (
                  <div className="unified-strip__mtd" title={item.mtd.tooltip}>
                    <span className="unified-strip__mtd-label">{item.mtd.label}</span>
                    <span className="unified-strip__mtd-val" data-tone={item.mtd.tone}>
                      {item.mtd.value}
                    </span>
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          <div className="unified-strip__footer">
            <div className="unified-strip__footer-left">
              <span className="unified-strip__month-pill">
                {monthMtd.monthFullLabel} · Day {monthMtd.dayOfMonth} of {monthMtd.daysInMonth}
              </span>
              <div
                className="unified-strip__mini-bar"
                role="progressbar"
                aria-label={`Month progress ${monthMtd.monthPct}%`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={monthMtd.monthPct}
              >
                <div
                  className="unified-strip__mini-fill"
                  style={{ width: `${monthMtd.monthPct}%` }}
                />
              </div>
              <span>{monthMtd.monthPct}% through month</span>
            </div>
            <div className="unified-strip__footer-right">
              {monthMtd.projected ? (
                <span className="unified-strip__eom" title={monthMtd.projected.tooltip}>
                  Est. EOM: {monthMtd.projected.adRevenue} ad rev · {monthMtd.projected.net} net
                </span>
              ) : null}
              {monthMtd.net ? (
                <span
                  className="unified-strip__net"
                  data-negative={monthMtd.net.negative ? 'true' : undefined}
                  title={monthMtd.net.tooltip}
                >
                  Net MTD: {monthMtd.net.value} ({monthMtd.net.breakdown})
                </span>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      {trafficQuality ? (
        <section className="traffic-quality" aria-label="Traffic quality correlation">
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

      {hasLongHistory && history ? (
        <LongRangeTrendsCard
          history={history}
          days={historyDays}
          expanded={trendsExpanded}
          onToggleExpanded={() => setTrendsExpanded((prev) => !prev)}
          onDaysChange={setHistoryDays}
        />
      ) : null}

      {enabledSources.length === 0 ? (
        <div className="md-card dashboard__empty">
          <h2 style={{ marginTop: 0 }}>No data sources configured</h2>
          <p style={{ color: 'var(--md-on-surface-variant)' }}>
            This dashboard stays empty until at least one source has credentials. See{' '}
            <code>docs/CREDENTIALS.md</code> for how to obtain each one, then set them in{' '}
            <code>.env</code> and restart.
          </p>
        </div>
      ) : (
        <div className="dashboard__grid">
          {enabledSources.map(({ key, title }) => {
            const state = states[key];
            return (
              <SourceCard
                key={key}
                title={title}
                status={cardStatus(state)}
                fetchedAt={state?.envelope?.fetchedAt ?? null}
                error={state?.error ?? stateError(state)}
                refreshing={state?.refreshing ?? false}
                wide={key === 'cloudflare'}
                onRefresh={() => void refreshOne(key)}
                subtitle={periodFor(state?.envelope?.data) ?? subtitleFor(key)}
              >
                <ErrorBoundary
                  inline
                  label={title}
                  resetKey={state?.envelope?.fetchedAt ?? state?.status}
                >
                  {renderPanel(key, state?.envelope?.data)}
                </ErrorBoundary>
              </SourceCard>
            );
          })}
        </div>
      )}

      <footer className="dashboard__footer">
        <span>
          Auto-refreshes every 10 minutes while open; “Refresh” re-fetches immediately.
        </span>
        {newestFetch ? <span title={newestFetch}>Last updated {dateTime(newestFetch)}</span> : null}
      </footer>
    </div>
  );
}

/* --------------------------- monthly rollup --------------------------- */

type SummaryMtd = {
  label: string;
  value: string;
  tone?: 'good' | 'bad';
  tooltip?: string;
};

type MonthMtdData = {
  monthFullLabel: string;
  mtdLabel: string;
  dayOfMonth: number;
  daysInMonth: number;
  monthPct: number;
  visitors?: SummaryMtd;
  pageviews?: SummaryMtd;
  clicks?: SummaryMtd;
  adRevenue?: SummaryMtd;
  aiSpend?: SummaryMtd;
  net?: {
    value: string;
    breakdown: string;
    negative: boolean;
    tooltip: string;
  };
  projected?: {
    adRevenue: string;
    net: string;
    tooltip: string;
  };
};

/**
 * Current-calendar-month (MTD) metrics extracted from already-loaded source
 * payloads so each cell in the unified strip displays its aligned month-to-date
 * total beneath the daily progress ring.
 */
function buildMonthMtd(states: Record<string, SourceState>): MonthMtdData {
  const now = new Date();
  const year = now.getFullYear();
  const monthIndex = now.getMonth();
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  const monthPct = Math.max(1, Math.min(100, Math.round((dayOfMonth / daysInMonth) * 100)));
  const monthStart = `${year}-${String(monthIndex + 1).padStart(2, '0')}-01`;
  const monthShort = now.toLocaleDateString(undefined, { month: 'short' });
  const monthFullLabel = now.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const mtdLabel = `${monthShort} MTD (${dayOfMonth}d)`;

  let visitors: SummaryMtd | undefined;
  let pageviews: SummaryMtd | undefined;
  let clicks: SummaryMtd | undefined;
  let adRevenueMtd: SummaryMtd | undefined;
  let aiSpendMtd: SummaryMtd | undefined;

  const ga4 = states.ga4?.envelope?.data as Ga4Payload | null | undefined;
  const ga4Daily = ga4?.sections?.daily?.ok ? ga4.sections.daily : null;
  const ga4Mtd = ga4Daily?.mtd ?? null;
  const sa = states.simpleAnalytics?.envelope?.data as SimpleAnalyticsPayload | null | undefined;
  const saDays = sa?.sections?.daily?.ok ? sa.sections.daily.days : null;

  if (ga4Mtd) {
    const span = ga4Daily?.mtdPeriod ? periodSpan(ga4Daily.mtdPeriod) : mtdLabel;
    if (num(ga4Mtd.totalUsers) !== null) {
      visitors = {
        label: mtdLabel,
        value: count(ga4Mtd.totalUsers),
        tooltip: `Google Analytics 4 · ${span}`,
      };
    }
    if (num(ga4Mtd.screenPageViews) !== null) {
      pageviews = {
        label: mtdLabel,
        value: count(ga4Mtd.screenPageViews),
        tooltip: `Google Analytics 4 · ${span}`,
      };
    }
  } else if (saDays && saDays.length > 0) {
    const mtdDays = saDays.filter((day) => day.date >= monthStart);
    if (mtdDays.length > 0) {
      const totalVisitors = mtdDays.reduce((sum, day) => sum + (num(day.visitors) ?? 0), 0);
      const totalPageviews = mtdDays.reduce((sum, day) => sum + (num(day.pageviews) ?? 0), 0);
      visitors = {
        label: mtdLabel,
        value: count(totalVisitors),
        tooltip: `Simple Analytics · ${mtdLabel}`,
      };
      pageviews = {
        label: mtdLabel,
        value: count(totalPageviews),
        tooltip: `Simple Analytics · ${mtdLabel}`,
      };
    }
  }

  const gsc = states.searchConsole?.envelope?.data as SearchConsolePayload | null | undefined;
  if (gsc?.mtd && num(gsc.mtd.clicks) !== null) {
    const span = periodSpan({ startDate: gsc.mtd.startDate, endDate: gsc.mtd.endDate });
    clicks = {
      label: mtdLabel,
      value: count(gsc.mtd.clicks),
      tooltip: `Search Console (${span}) · CTR ${percentFromRatio(gsc.mtd.ctr)} · avg pos ${position(gsc.mtd.position)}`,
    };
  }

  const ads = states.adsense?.envelope?.data as AdSensePayload | null | undefined;
  const adsMtd = ads?.sections?.mtd?.ok ? ads.sections.mtd : null;
  const adsDaily = ads?.sections?.daily?.ok ? ads.sections.daily : null;
  const adsSummary = ads?.sections?.summary?.ok ? ads.sections.summary : null;
  let adRevenueNum: number | null = null;
  let adCurrency: string | null = null;
  let adTooltip: string | undefined;

  if (adsMtd && num(adsMtd.estimatedEarnings) !== null) {
    adRevenueNum = num(adsMtd.estimatedEarnings);
    adCurrency = adsMtd.currency ?? (adsSummary?.currency ?? null);
    const span = periodSpan({ startDate: adsMtd.startDate, endDate: adsMtd.endDate });
    adTooltip =
      adsMtd.rpm != null
        ? `AdSense (${span}) · RPM ${money(adsMtd.rpm, adCurrency)}`
        : `AdSense · ${span}`;
  } else if (adsDaily) {
    const rows = (adsDaily.rows ?? adsDaily.days ?? []).filter(
      (row) => typeof row.date === 'string' && row.date >= monthStart,
    );
    if (rows.length > 0) {
      adRevenueNum = rows.reduce((sum, row) => sum + (num(row.estimatedEarnings) ?? 0), 0);
      adCurrency = adsDaily.currency ?? adsSummary?.currency ?? null;
      adTooltip = `AdSense · ${mtdLabel}`;
    }
  }

  if (adRevenueNum !== null) {
    adRevenueMtd = {
      label: mtdLabel,
      value: money(adRevenueNum, adCurrency),
      tooltip: adTooltip,
    };
  }

  const azure = states.azure?.envelope?.data as AzurePayload | null | undefined;
  const azureCost = azure?.sections?.cost?.ok ? azure.sections.cost : null;
  const or = states.openrouter?.envelope?.data as OpenRouterPayload | null | undefined;
  const orKey = or?.sections?.key?.ok ? or.sections.key : null;
  const orActivity = or?.sections?.activity?.ok ? or.sections.activity : null;

  const azureTotal = azureCost ? num(azureCost.total) : null;
  const orDailyRows = orActivity?.daily ?? orActivity?.points ?? null;
  const orMtdFromActivity =
    orDailyRows && orDailyRows.length > 0
      ? orDailyRows
          .filter((row) => typeof row.date === 'string' && row.date >= monthStart)
          .reduce((sum, row) => sum + (num(row.usage) ?? 0), 0)
      : null;
  const orTotal = orMtdFromActivity ?? num(orKey?.usageMonthly);
  const aiSpendNum =
    azureTotal !== null || orTotal !== null ? (azureTotal ?? 0) + (orTotal ?? 0) : null;
  const spendCurrency = azureCost?.currency ?? adCurrency ?? 'USD';

  let net: MonthMtdData['net'];
  if (adRevenueNum !== null) {
    const billableAiNum = orTotal ?? 0;
    const netValue = adRevenueNum - billableAiNum;
    const currency = adCurrency ?? spendCurrency;
    const formattedNet = `${netValue >= 0 ? '+' : ''}${money(netValue, currency)}`;
    const revStr = money(adRevenueNum, currency);
    if (orTotal !== null) {
      const orStr = money(orTotal, currency);
      net = {
        value: formattedNet,
        breakdown: `Ad rev ${revStr} − OpenRouter ${orStr}`,
        negative: netValue < 0,
        tooltip: `${monthFullLabel} MTD: Ad revenue (${revStr}) minus OpenRouter spend (${orStr}); Azure excluded`,
      };
    } else {
      net = {
        value: formattedNet,
        breakdown: `Ad rev ${revStr}`,
        negative: netValue < 0,
        tooltip: `${monthFullLabel} MTD: Ad revenue (${revStr}); Azure excluded`,
      };
    }
  }

  if (aiSpendNum !== null) {
    const parts = [
      azureTotal !== null ? `Azure MTD ${money(azureTotal, spendCurrency)}` : null,
      orTotal !== null ? `OpenRouter MTD ${money(orTotal, 'USD')}` : null,
    ].filter(Boolean);
    aiSpendMtd = {
      label: mtdLabel,
      value: money(aiSpendNum, spendCurrency),
      tooltip: parts.join(' + '),
    };
  }

  let projected: MonthMtdData['projected'];
  if (dayOfMonth >= 3 && adRevenueNum !== null) {
    const multiplier = daysInMonth / dayOfMonth;
    const currency = adCurrency ?? spendCurrency;
    const projAd = adRevenueNum * multiplier;
    const projNet = (adRevenueNum - (orTotal ?? 0)) * multiplier;
    const pct = Math.round((dayOfMonth / daysInMonth) * 100);
    projected = {
      adRevenue: money(projAd, currency),
      net: `${projNet >= 0 ? '+' : ''}${money(projNet, currency)}`,
      tooltip: `Linear run-rate projection using ${dayOfMonth}/${daysInMonth} days elapsed (${pct}%): MTD × (${daysInMonth} / ${dayOfMonth})`,
    };
  }

  return {
    monthFullLabel,
    mtdLabel,
    dayOfMonth,
    daysInMonth,
    monthPct,
    visitors,
    pageviews,
    clicks,
    adRevenue: adRevenueMtd,
    aiSpend: aiSpendMtd,
    net,
    projected,
  };
}

/* ------------------------------ headline ------------------------------ */

type SummaryPace = {
  yesterdayValue: string;
  deltaText: string;
  direction: 'up' | 'down' | 'flat';
  markerRatio?: number;
  tooltip?: string;
};

type SummaryItem = {
  label: string;
  value: string;
  hint: string;
  progress?: { ratio: number; text: string };
  pace?: SummaryPace;
  mtd?: SummaryMtd;
};

function progressOf(current: number | null | undefined, previous: number | null | undefined) {
  const cur = num(current);
  const prev = num(previous);
  if (cur === null || prev === null || prev <= 0) return undefined;
  const ratio = Math.max(0, cur / prev);
  const pct = Math.round(ratio * 100);
  return { ratio, text: `${pct}%` };
}

function paceOf(
  current: number | null | undefined,
  sameTimeYesterday: number | null | undefined,
  fullYesterday: number | null | undefined,
  formatValue: (value: number) => string,
  prevFetchedAt?: string | null,
): SummaryPace | undefined {
  const cur = num(current);
  const prev = num(sameTimeYesterday);
  if (cur === null || prev === null) return undefined;

  let direction: SummaryPace['direction'] = 'flat';
  let deltaText = '0%';
  if (prev > 0) {
    const pct = Math.round(((cur - prev) / prev) * 100);
    if (pct > 0) {
      direction = 'up';
      deltaText = `▲ ${pct}%`;
    } else if (pct < 0) {
      direction = 'down';
      deltaText = `▼ ${Math.abs(pct)}%`;
    }
  } else if (cur > 0) {
    direction = 'up';
    deltaText = `▲ +${formatValue(cur)}`;
  }

  const full = num(fullYesterday);
  const markerRatio =
    full !== null && full > 0 ? Math.max(0, Math.min(1, prev / full)) : undefined;

  const tooltip = prevFetchedAt
    ? `Compared to ${formatValue(prev)} at ${dateTime(prevFetchedAt)}`
    : undefined;

  return {
    yesterdayValue: formatValue(prev),
    deltaText,
    direction,
    markerRatio,
    tooltip,
  };
}

function ProgressRing({
  ratio,
  text,
  label,
  markerRatio,
  markerTitle,
}: {
  ratio: number;
  text: string;
  label: string;
  markerRatio?: number;
  markerTitle?: string;
}) {
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(1, Math.max(0, ratio));
  const offset = circumference * (1 - clamped);
  const beat = ratio >= 1;
  const markerDeg =
    markerRatio !== undefined ? Math.min(1, Math.max(0, markerRatio)) * 360 : null;

  return (
    <div
      className="progress-ring"
      data-beat={beat ? 'true' : undefined}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(ratio * 100)}
      title={markerTitle}
    >
      <svg className="progress-ring__svg" viewBox="0 0 64 64" width={64} height={64} aria-hidden="true">
        <circle className="progress-ring__track" cx={32} cy={32} r={radius} />
        {clamped > 0 ? (
          <circle
            className="progress-ring__fill"
            cx={32}
            cy={32}
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={offset}
          />
        ) : null}
        {markerDeg !== null ? (
          <g transform={`rotate(${markerDeg} 32 32)`}>
            <line
              className="progress-ring__tick-halo"
              x1={32 + radius - 4.5}
              y1={32}
              x2={32 + radius + 4.5}
              y2={32}
            />
            <line
              className="progress-ring__tick"
              x1={32 + radius - 4}
              y1={32}
              x2={32 + radius + 4}
              y2={32}
            />
          </g>
        ) : null}
      </svg>
      <span className="progress-ring__text">{text}</span>
    </div>
  );
}

/**
 * The strip above the tiles. Each entry comes from the payload that is already
 * on the page — it never triggers a fetch, and a source that has no data is
 * simply absent rather than showing a zero that implies "no traffic".
 */
function buildSummary(
  states: Record<string, SourceState>,
  monthMtd: MonthMtdData,
  baseline: PaceBaseline = 'yesterday',
): SummaryItem[] {
  const items: SummaryItem[] = [];
  const prevFor = (key: SourceKey) =>
    baseline === '7d'
      ? states[key]?.envelope?.sameTimeLastWeek
      : states[key]?.envelope?.sameTimeYesterday;

  const ga4 = states.ga4?.envelope?.data as Ga4Payload | null | undefined;
  const ga4Prev = prevFor('ga4');
  const ga4PrevPayload = ga4Prev?.payload as Ga4Payload | null | undefined;
  const sa = states.simpleAnalytics?.envelope?.data as SimpleAnalyticsPayload | null | undefined;
  if (ga4?.sections?.daily?.ok) {
    const prevDaily = ga4PrevPayload?.sections?.daily?.ok ? ga4PrevPayload.sections.daily : null;
    items.push({
      label: 'Visitors today',
      value: count(ga4.sections.daily.today.totalUsers),
      hint: prevDaily
        ? `${count(ga4.sections.daily.yesterday.totalUsers)} full yesterday`
        : `Yesterday: ${count(ga4.sections.daily.yesterday.totalUsers)}`,
      progress: progressOf(
        ga4.sections.daily.today.totalUsers,
        ga4.sections.daily.yesterday.totalUsers,
      ),
      pace: paceOf(
        ga4.sections.daily.today.totalUsers,
        prevDaily?.today.totalUsers,
        ga4.sections.daily.yesterday.totalUsers,
        count,
        ga4Prev?.fetchedAt,
      ),
      mtd: monthMtd.visitors,
    });
    items.push({
      label: 'Page views today',
      value: count(ga4.sections.daily.today.screenPageViews),
      hint: prevDaily
        ? `${count(ga4.sections.daily.yesterday.screenPageViews)} full yesterday`
        : `Yesterday: ${count(ga4.sections.daily.yesterday.screenPageViews)}`,
      progress: progressOf(
        ga4.sections.daily.today.screenPageViews,
        ga4.sections.daily.yesterday.screenPageViews,
      ),
      pace: paceOf(
        ga4.sections.daily.today.screenPageViews,
        prevDaily?.today.screenPageViews,
        ga4.sections.daily.yesterday.screenPageViews,
        count,
        ga4Prev?.fetchedAt,
      ),
      mtd: monthMtd.pageviews,
    });
  } else if (ga4?.sections?.totals?.ok) {
    items.push({
      label: 'Sessions',
      value: count(ga4.sections.totals.sessions),
      hint: ga4.period ? periodSpan(ga4.period) : 'Google Analytics 4',
    });
  } else if (sa?.sections?.summary?.ok) {
    items.push({
      label: 'Visitors',
      value: count(sa.sections.summary.visitors),
      hint: sa.period ? periodSpan(sa.period) : 'Simple Analytics',
    });
  }

  const gsc = states.searchConsole?.envelope?.data as SearchConsolePayload | null | undefined;
  const gscPrev = prevFor('searchConsole');
  const gscPrevPayload = gscPrev?.payload as SearchConsolePayload | null | undefined;
  if (gsc?.daily?.today || gsc?.daily?.yesterday) {
    const todayClicks = gsc.daily.today ? count(gsc.daily.today.clicks) : 'Pending';
    const yesterdayClicks = gsc.daily.yesterday ? count(gsc.daily.yesterday.clicks) : 'Pending';
    const prevTodayClicks =
      gscPrevPayload?.daily?.today &&
      gscPrevPayload.daily.todayDate !== gsc.daily.todayDate
        ? gscPrevPayload.daily.today.clicks
        : null;
    const pace = paceOf(
      gsc.daily.today?.clicks,
      prevTodayClicks,
      gsc.daily.yesterday?.clicks,
      count,
      gscPrev?.fetchedAt,
    );
    items.push({
      label: 'Search clicks today',
      value: todayClicks,
      hint: pace ? `${yesterdayClicks} full yesterday` : `Yesterday: ${yesterdayClicks}`,
      progress: progressOf(gsc.daily.today?.clicks, gsc.daily.yesterday?.clicks),
      pace,
      mtd: monthMtd.clicks,
    });
  } else if (gsc?.daily?.latest) {
    items.push({
      label: `Search clicks (${shortDate(gsc.daily.latest.date)})`,
      value: count(gsc.daily.latest.clicks),
      hint: gsc.daily.previous
        ? `Prior day: ${count(gsc.daily.previous.clicks)}`
        : 'Latest available (GSC lag)',
      progress: progressOf(gsc.daily.latest.clicks, gsc.daily.previous?.clicks),
    });
  } else if (gsc?.totals) {
    items.push({
      label: 'Search clicks',
      value: count(gsc.totals.clicks),
      hint: `CTR ${percentFromRatio(gsc.totals.ctr)} · position ${position(gsc.totals.position)}`,
    });
  }

  const ads = states.adsense?.envelope?.data as AdSensePayload | null | undefined;
  const adsPrev = prevFor('adsense');
  const adsPrevPayload = adsPrev?.payload as AdSensePayload | null | undefined;
  const adsDaily = ads?.sections?.daily;
  const adsSummary = ads?.sections?.summary;
  if (adsDaily?.ok && (adsDaily.today || adsDaily.yesterday)) {
    const currency = adsDaily.currency ?? (adsSummary?.ok ? adsSummary.currency : null);
    const prevAdsDaily = adsPrevPayload?.sections?.daily;
    const prevSameDayEarnings =
      prevAdsDaily?.ok &&
      (prevAdsDaily.today || prevAdsDaily.yesterday) &&
      (!adsDaily.todayDate || prevAdsDaily.todayDate !== adsDaily.todayDate)
        ? (prevAdsDaily.today?.estimatedEarnings ?? 0)
        : null;
    const fmtMoney = (value: number) => money(value, currency);
    const fullYesterdayFormatted = adsDaily.yesterday
      ? money(adsDaily.yesterday.estimatedEarnings, currency)
      : money(0, currency);
    const pace = paceOf(
      adsDaily.today?.estimatedEarnings ?? 0,
      prevSameDayEarnings,
      adsDaily.yesterday?.estimatedEarnings,
      fmtMoney,
      adsPrev?.fetchedAt,
    );
    items.push({
      label: 'Ad revenue today',
      value: adsDaily.today ? money(adsDaily.today.estimatedEarnings, currency) : money(0, currency),
      hint: pace ? `${fullYesterdayFormatted} full yesterday` : `Yesterday: ${fullYesterdayFormatted}`,
      progress: progressOf(
        adsDaily.today?.estimatedEarnings ?? 0,
        adsDaily.yesterday?.estimatedEarnings,
      ),
      pace,
      mtd: monthMtd.adRevenue,
    });
  } else if (adsSummary?.ok && adsSummary.estimatedEarnings !== undefined) {
    items.push({
      label: 'Ad revenue',
      value: money(adsSummary.estimatedEarnings, adsSummary.currency),
      hint: adsSummary.rpm === undefined ? 'Estimated earnings' : `RPM ${money(adsSummary.rpm, adsSummary.currency)}`,
    });
  }

  const azure = states.azure?.envelope?.data as AzurePayload | null | undefined;
  const azureCost = azure?.sections?.cost;
  const or = states.openrouter?.envelope?.data as OpenRouterPayload | null | undefined;
  const orKey = or?.sections?.key;
  const azureTotal = azureCost?.ok ? num(azureCost.total) : null;
  const orTotal = orKey?.ok ? num(orKey.usage) : null;
  if (azureTotal !== null || orTotal !== null) {
    const total = (azureTotal ?? 0) + (orTotal ?? 0);
    const parts = [
      azureTotal !== null ? 'Azure' : null,
      orTotal !== null ? 'OpenRouter' : null,
    ].filter(Boolean);
    const currency = azureCost?.ok ? azureCost.currency : null;
    items.push({
      label: 'AI spend',
      value: money(total, currency ?? 'USD'),
      hint: parts.join(' + '),
      mtd: monthMtd.aiSpend,
    });
  }

  return items;
}

function buildTrafficQuality(
  config: PublicConfig,
  states: Record<string, SourceState>,
): { label: string; value: string; hint?: string }[] | null {
  const adsEnabled = Boolean(config.sources?.adsense?.enabled);
  const cfEnabled = Boolean(config.sources?.cloudflare?.enabled);
  const ga4Enabled = Boolean(config.sources?.ga4?.enabled);
  if (!adsEnabled || (!cfEnabled && !ga4Enabled)) return null;

  const ads = states.adsense?.envelope?.data as AdSensePayload | null | undefined;
  const cf = states.cloudflare?.envelope?.data as CloudflarePayload | null | undefined;
  const ga4 = states.ga4?.envelope?.data as Ga4Payload | null | undefined;
  if (!ads && !cf && !ga4) return null;

  const items: { label: string; value: string; hint?: string }[] = [];

  if (cfEnabled) {
    const waf = cf?.sections?.waf;
    if (waf?.ok) {
      const topAction = waf.byAction?.[0];
      items.push({
        label: `WAF mitigated (${waf.windowHours}h)`,
        value: count(waf.totalEvents),
        hint: topAction ? `Top: ${topAction.action}` : 'Cloudflare WAF',
      });
    } else {
      items.push({
        label: 'WAF mitigated (24h)',
        value: '—',
        hint: waf ? 'Unavailable' : 'Cloudflare',
      });
    }
  }

  if (ga4Enabled) {
    const ga4Daily = ga4?.sections?.daily?.ok ? ga4.sections.daily : null;
    const ga4Totals = ga4?.sections?.totals?.ok ? ga4.sections.totals : null;
    const engagement =
      ga4Daily?.yesterday?.engagementRate ??
      ga4Totals?.engagementRate ??
      ga4Daily?.today?.engagementRate ??
      null;
    const engagementHint =
      ga4Daily?.yesterday?.engagementRate !== null && ga4Daily?.yesterday?.engagementRate !== undefined
        ? 'Yesterday'
        : ga4Totals?.engagementRate !== null && ga4Totals?.engagementRate !== undefined
          ? '28d'
          : ga4Daily?.today?.engagementRate !== null && ga4Daily?.today?.engagementRate !== undefined
            ? 'Today'
            : 'GA4';
    items.push({
      label: 'Engagement rate',
      value: percentFromRatio(engagement),
      hint: engagementHint,
    });
  }

  const adsDaily = ads?.sections?.daily?.ok ? ads.sections.daily : null;
  const adsSummary = ads?.sections?.summary?.ok ? ads.sections.summary : null;
  const coverage =
    adsDaily?.yesterday?.coverage ??
    adsSummary?.coverage ??
    adsDaily?.today?.coverage ??
    null;
  const coverageHint =
    adsDaily?.yesterday?.coverage !== null && adsDaily?.yesterday?.coverage !== undefined
      ? 'Yesterday'
      : adsSummary?.coverage !== null && adsSummary?.coverage !== undefined
        ? '30d'
        : adsDaily?.today?.coverage !== null && adsDaily?.today?.coverage !== undefined
          ? 'Today'
          : 'AdSense';
  const viewability =
    adsDaily?.yesterday?.viewability ??
    adsSummary?.viewability ??
    adsDaily?.today?.viewability ??
    null;
  const viewabilityHint =
    adsDaily?.yesterday?.viewability !== null && adsDaily?.yesterday?.viewability !== undefined
      ? 'Yesterday'
      : adsSummary?.viewability !== null && adsSummary?.viewability !== undefined
        ? '30d'
        : adsDaily?.today?.viewability !== null && adsDaily?.today?.viewability !== undefined
          ? 'Today'
          : 'AdSense';

  items.push({
    label: 'Ad coverage',
    value: percentFromRatio(coverage),
    hint: coverageHint,
  });
  items.push({
    label: 'Ad viewability',
    value: percentFromRatio(viewability),
    hint: viewabilityHint,
  });

  return items;
}

function periodSpan(period: { startDate?: string | null; endDate?: string | null }): string {
  const start = period.startDate ? shortDate(period.startDate) : null;
  const end = period.endDate ? shortDate(period.endDate) : null;
  if (start && end) return `${start} – ${end}`;
  return start ?? end ?? '';
}

/* ------------------------------------------------------------------ */

function cardStatus(state: SourceState | undefined): CardStatus {
  if (!state) return 'loading';
  if (state.status === 'loading') return 'loading';
  if (state.status === 'unavailable') return 'error';
  if (state.refreshing) return 'loading';
  const health = state.envelope?.health;
  if (health && health.ok === false && health.lastError) return 'error';
  if (!state.envelope?.data) return 'idle';
  return payloadIsPartial(state.envelope.data) ? 'partial' : 'ok';
}

/** A payload is partial when any section failed, even if the envelope is ok. */
function payloadIsPartial(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const record = payload as {
    ok?: boolean;
    errors?: unknown;
    sections?: Record<string, { ok?: boolean } | undefined>;
  };
  if (record.ok === false) return true;
  if (record.errors && Object.keys(record.errors).length > 0) return true;
  return Object.values(record.sections ?? {}).some((section) => section?.ok === false);
}

function stateError(state: SourceState | undefined): string | null {
  if (!state?.envelope) return null;
  const health = state.envelope.health;
  if (health?.lastError) return String(health.lastError);
  const payload = state.envelope.data as { errors?: Record<string, unknown> } | null;
  const messages = payload?.errors ? Object.values(payload.errors).filter(Boolean).map(String) : [];
  return messages.length > 0 ? messages.join(' · ') : null;
}

function periodFor(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const period = (payload as { period?: { startDate?: string; endDate?: string } }).period;
  if (!period?.startDate && !period?.endDate) return null;
  const start = period.startDate ? shortDate(period.startDate) : null;
  const end = period.endDate ? shortDate(period.endDate) : null;
  if (start && end) return `${start} – ${end}`;
  return start ?? end;
}

function shortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function subtitleFor(key: SourceKey): string {
  switch (key) {
    case 'ga4':
      return 'Last 28 days · Google Analytics 4';
    case 'searchConsole':
      return 'Last 28 days · Search Console';
    case 'adsense':
      return 'Last 30 days · AdSense';
    case 'azure':
      return 'Azure Cost Management + Monitor';
    case 'openrouter':
      return 'OpenRouter credits and usage';
    case 'simpleAnalytics':
      return 'Simple Analytics';
    case 'cloudflare':
      return 'Edge traffic, Web Analytics, WAF, Workers & Pages';
    default:
      return '';
  }
}

/**
 * Payloads are fetched with a known source key, so the cast is a narrowing, not
 * a guess: the server contract per key is asserted by server/test/sources-*.js.
 */
function renderPanel(key: SourceKey, payload: unknown) {
  if (!payload) return null;
  switch (key) {
    case 'ga4':
      return <Ga4Panel payload={payload as Ga4Payload} />;
    case 'adsense':
      return <AdSensePanel payload={payload as AdSensePayload} />;
    case 'searchConsole':
      return <SearchConsolePanel payload={payload as SearchConsolePayload} />;
    case 'azure':
      return <AzurePanel payload={payload as AzurePayload} />;
    case 'openrouter':
      return <OpenRouterPanel payload={payload as OpenRouterPayload} />;
    case 'simpleAnalytics':
      return <SimpleAnalyticsPanel payload={payload as SimpleAnalyticsPayload} />;
    case 'cloudflare':
      return <CloudflarePanel payload={payload as CloudflarePayload} />;
    default:
      return null;
  }
}

/* ------------------------ long-range trends ------------------------ */

const TREND_METRICS: {
  key: keyof Omit<HistoryPoint, 'date'>;
  label: string;
  format: (value: number) => string;
}[] = [
  { key: 'visitors', label: 'Visitors', format: (v) => count(v) },
  { key: 'pageviews', label: 'Page views', format: (v) => count(v) },
  { key: 'clicks', label: 'Search clicks', format: (v) => count(v) },
  { key: 'adRevenue', label: 'Ad revenue', format: (v) => money(v, 'USD') },
  { key: 'aiSpend', label: 'AI spend', format: (v) => money(v, 'USD') },
  { key: 'wafEvents', label: 'WAF events', format: (v) => count(v) },
];

const HISTORY_RANGE_OPTIONS: { days: HistoryDays; label: string }[] = [
  { days: 30, label: '30d' },
  { days: 90, label: '90d' },
  { days: 365, label: '1y' },
];

function TrendSparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const width = 220;
  const height = 44;
  const pad = 3;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const stepX = (width - pad * 2) / (values.length - 1);
  const points = values
    .map((val, idx) => {
      const x = pad + idx * stepX;
      const y = height - pad - ((val - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const lastX = pad + (values.length - 1) * stepX;
  const lastY = height - pad - ((values[values.length - 1] - min) / span) * (height - pad * 2);

  return (
    <svg
      className="sparkline"
      viewBox={`0 0 ${width} ${height}`}
      height={height}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <polyline className="sparkline__line" fill="none" points={points} />
      <circle className="sparkline__dot" cx={lastX} cy={lastY} r={2.5} />
    </svg>
  );
}

function shortIsoDate(value: string): string {
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function LongRangeTrendsCard({
  history,
  days,
  expanded,
  onToggleExpanded,
  onDaysChange,
}: {
  history: HistoryResponse;
  days: HistoryDays;
  expanded: boolean;
  onToggleExpanded: () => void;
  onDaysChange: (days: HistoryDays) => void;
}) {
  const cards = useMemo(() => {
    return TREND_METRICS.map((metric) => {
      const points = history.series
        .map((row) => ({ date: row.date, value: num(row[metric.key]) }))
        .filter((pt): pt is { date: string; value: number } => pt.value !== null);
      if (points.length === 0) return null;
      const values = points.map((pt) => pt.value);
      const total = values.reduce((sum, v) => sum + v, 0);
      const latest = values[values.length - 1];
      return {
        ...metric,
        points,
        values,
        total,
        latest,
      };
    }).filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }, [history.series]);

  if (cards.length === 0) return null;

  return (
    <section className="md-card trends-card" aria-label="Long-range trends">
      <div className="trends-card__head">
        <div className="trends-card__titles">
          <h2 className="source-card__title">Long-range trends</h2>
          <p className="source-card__subtitle">
            {history.series.length} daily rollup{history.series.length === 1 ? '' : 's'} ·{' '}
            {shortIsoDate(history.startDate)} – {shortIsoDate(history.endDate)}
          </p>
        </div>
        <div className="trends-card__controls">
          {expanded ? (
            <div className="baseline-toggle" role="group" aria-label="Trends range">
              {HISTORY_RANGE_OPTIONS.map((option) => (
                <button
                  key={option.days}
                  type="button"
                  className="baseline-toggle__btn"
                  data-active={days === option.days ? 'true' : undefined}
                  aria-pressed={days === option.days}
                  onClick={() => onDaysChange(option.days)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            className="md-button md-button--text"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
          >
            {expanded ? 'Hide trends' : 'Show trends'}
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="trends-card__grid">
          {cards.map((metric) => (
            <div key={metric.key} className="trends-card__metric">
              <div className="trends-card__metric-head">
                <span className="stat__label">{metric.label}</span>
                <span className="trends-card__metric-total">
                  {metric.format(metric.total)}
                </span>
              </div>
              <TrendSparkline values={metric.values} />
              <div className="trends-card__metric-foot">
                <span>{shortIsoDate(metric.points[0].date)}</span>
                <span>Latest: {metric.format(metric.latest)}</span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
