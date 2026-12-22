import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { HeaderRefreshAction } from '../components/AppShell.js';
import {
  type KeywordDetailResponse,
  type KeywordsQueryParams,
  type KeywordsResponse,
  type PublicConfig,
  type SearchConsoleDailyRow,
  type SearchConsoleDevice,
  type SearchConsoleSearchType,
  fetchKeywordDetail,
  fetchKeywords,
} from '../lib/api.js';
import {
  count,
  dateTime,
  percentFromRatio,
  position,
  relativeTime,
} from '../lib/format.js';

type RangePreset = 'yesterday' | '7' | '28' | '90' | '180' | '365' | '480' | 'custom';
type SegmentKey = 'all' | 'striking' | 'lowCtr' | 'rising' | 'falling' | 'new';
type SortKey = 'query' | 'clicks' | 'clicksDelta' | 'impressions' | 'ctr' | 'position' | 'positionDelta';
type SortDir = 'asc' | 'desc';
type ChartMetric = 'clicks' | 'impressions' | 'ctr' | 'position';

const RANGE_PRESETS: { key: RangePreset; label: string }[] = [
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7', label: '7d' },
  { key: '28', label: '28d' },
  { key: '90', label: '90d' },
  { key: '180', label: '6m' },
  { key: '365', label: '12m' },
  { key: '480', label: '16m' },
  { key: 'custom', label: 'Custom' },
];

const ROW_LIMITS = [500, 1000, 5000, 25000];
const PAGE_SIZE = 50;

export function Keywords({
  config,
  onRefreshActionChange,
}: {
  config: PublicConfig;
  onRefreshActionChange?: (action: HeaderRefreshAction | null) => void;
}) {
  const gscEnabled = Boolean(config.sources?.searchConsole?.enabled);

  // Server query controls
  const [rangePreset, setRangePreset] = useState<RangePreset>('28');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [appliedCustom, setAppliedCustom] = useState<{ startDate: string; endDate: string } | null>(
    null,
  );
  const [compare, setCompare] = useState(true);
  const [searchType, setSearchType] = useState<SearchConsoleSearchType>('web');
  const [device, setDevice] = useState<SearchConsoleDevice>('');
  const [rowLimit, setRowLimit] = useState<number>(1000);
  const [pageFilterInput, setPageFilterInput] = useState('');
  const [appliedPageFilter, setAppliedPageFilter] = useState('');
  const [serverQueryFilter, setServerQueryFilter] = useState('');

  // Client-side table controls
  const [searchText, setSearchText] = useState('');
  const [segment, setSegment] = useState<SegmentKey>('all');
  const [sortKey, setSortKey] = useState<SortKey>('clicks');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [pageIndex, setPageIndex] = useState(0);
  const [chartMetric, setChartMetric] = useState<ChartMetric>('clicks');

  // Data state
  const [data, setData] = useState<KeywordsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Keyword drilldown drawer state
  const [selectedQuery, setSelectedQuery] = useState<string | null>(null);
  const [detail, setDetail] = useState<KeywordDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const activeParams = useMemo<KeywordsQueryParams | null>(() => {
    if (rangePreset === 'yesterday') {
      return {
        preset: 'yesterday',
        compare,
        searchType,
        device,
        page: appliedPageFilter || undefined,
        query: serverQueryFilter || undefined,
        limit: rowLimit,
      };
    }
    if (rangePreset === 'custom') {
      if (!appliedCustom) return null;
      return {
        startDate: appliedCustom.startDate,
        endDate: appliedCustom.endDate,
        compare,
        searchType,
        device,
        page: appliedPageFilter || undefined,
        query: serverQueryFilter || undefined,
        limit: rowLimit,
      };
    }
    return {
      days: Number(rangePreset),
      compare,
      searchType,
      device,
      page: appliedPageFilter || undefined,
      query: serverQueryFilter || undefined,
      limit: rowLimit,
    };
  }, [
    rangePreset,
    appliedCustom,
    compare,
    searchType,
    device,
    appliedPageFilter,
    serverQueryFilter,
    rowLimit,
  ]);

  // Fetch keywords whenever server params or reloadNonce change
  useEffect(() => {
    if (!gscEnabled || !activeParams) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    fetchKeywords(activeParams, controller.signal)
      .then((response) => {
        setData(response);
        setLoading(false);
        setPageIndex(0);
      })
      .catch((err: Error) => {
        if (controller.signal.aborted) return;
        setError(err.message);
        setLoading(false);
      });

    return () => controller.abort();
  }, [gscEnabled, activeParams, reloadNonce]);

  // Fetch single keyword detail when selected
  useEffect(() => {
    if (!gscEnabled || !selectedQuery || !activeParams) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);

    fetchKeywordDetail(
      selectedQuery,
      {
        preset: activeParams.preset,
        days: activeParams.days,
        startDate: activeParams.startDate,
        endDate: activeParams.endDate,
        searchType: activeParams.searchType,
        device: activeParams.device,
        page: activeParams.page,
      },
      controller.signal,
    )
      .then((response) => {
        setDetail(response);
        setDetailLoading(false);
      })
      .catch((err: Error) => {
        if (controller.signal.aborted) return;
        setDetailError(err.message);
        setDetailLoading(false);
      });

    return () => controller.abort();
  }, [gscEnabled, selectedQuery, activeParams]);

  // Close drawer on Escape
  useEffect(() => {
    if (!selectedQuery) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedQuery(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectedQuery]);

  // Wire header Refresh button
  const triggerRefresh = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!onRefreshActionChange) return;
    if (!gscEnabled) {
      onRefreshActionChange(null);
      return;
    }
    onRefreshActionChange({
      onRefresh: triggerRefresh,
      refreshing: loading,
      label: 'Refresh',
      lastUpdated: data?.fetchedAt ? `Updated ${relativeTime(data.fetchedAt)}` : undefined,
      lastUpdatedTitle: data?.fetchedAt ?? undefined,
    });
  }, [gscEnabled, loading, data?.fetchedAt, onRefreshActionChange, triggerRefresh]);

  useEffect(() => {
    return () => onRefreshActionChange?.(null);
  }, [onRefreshActionChange]);

  // Reset segment if compare turned off while on a comparison segment
  useEffect(() => {
    if (!compare && (segment === 'rising' || segment === 'falling' || segment === 'new')) {
      setSegment('all');
    }
  }, [compare, segment]);

  // Compute segment counts and filtered rows
  const allKeywords = data?.keywords ?? [];

  const segmentCounts = useMemo(() => {
    let striking = 0;
    let lowCtr = 0;
    let rising = 0;
    let falling = 0;
    let fresh = 0;
    for (const row of allKeywords) {
      if (row.position >= 4 && row.position <= 20 && row.impressions >= 20) striking += 1;
      if (row.impressions >= 100 && row.ctr < 0.02 && row.position <= 15) lowCtr += 1;
      if ((row.clicksDelta ?? 0) > 0) rising += 1;
      if ((row.clicksDelta ?? 0) < 0) falling += 1;
      if (row.isNew && row.clicks > 0) fresh += 1;
    }
    return {
      all: allKeywords.length,
      striking,
      lowCtr,
      rising,
      falling,
      new: fresh,
    };
  }, [allKeywords]);

  const filteredKeywords = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    const filtered = allKeywords.filter((row) => {
      if (needle && !row.query.toLowerCase().includes(needle)) return false;
      switch (segment) {
        case 'striking':
          return row.position >= 4 && row.position <= 20 && row.impressions >= 20;
        case 'lowCtr':
          return row.impressions >= 100 && row.ctr < 0.02 && row.position <= 15;
        case 'rising':
          return (row.clicksDelta ?? 0) > 0;
        case 'falling':
          return (row.clicksDelta ?? 0) < 0;
        case 'new':
          return row.isNew && row.clicks > 0;
        default:
          return true;
      }
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    return filtered.sort((a, b) => {
      if (sortKey === 'query') {
        return a.query.localeCompare(b.query) * dir;
      }
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av - bv) * dir;
    });
  }, [allKeywords, searchText, segment, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(filteredKeywords.length / PAGE_SIZE));
  const safePage = Math.min(pageIndex, totalPages - 1);
  const pageRows = useMemo(
    () => filteredKeywords.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [filteredKeywords, safePage],
  );

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      // Position and query default to ascending (rank #1 first, A–Z first)
      setSortDir(key === 'position' || key === 'query' ? 'asc' : 'desc');
    }
    setPageIndex(0);
  };

  const handleSelectSegment = (next: SegmentKey) => {
    setSegment(next);
    setPageIndex(0);
    if (next === 'striking' || next === 'lowCtr') {
      setSortKey('impressions');
      setSortDir('desc');
    } else if (next === 'rising') {
      setSortKey('clicksDelta');
      setSortDir('desc');
    } else if (next === 'falling') {
      setSortKey('clicksDelta');
      setSortDir('asc');
    } else if (next === 'new' || next === 'all') {
      setSortKey('clicks');
      setSortDir('desc');
    }
  };

  const handleRangeChange = (next: RangePreset) => {
    setRangePreset(next);
    if (next === 'custom' && !customStart && data?.period) {
      setCustomStart(data.period.startDate);
      setCustomEnd(data.period.endDate);
      setAppliedCustom({ startDate: data.period.startDate, endDate: data.period.endDate });
    }
  };

  const handleApplyCustom = (event: React.FormEvent) => {
    event.preventDefault();
    if (customStart && customEnd && customStart <= customEnd) {
      setAppliedCustom({ startDate: customStart, endDate: customEnd });
    }
  };

  const handleApplyPageFilter = (event: React.FormEvent) => {
    event.preventDefault();
    setAppliedPageFilter(pageFilterInput.trim());
  };

  const handleExportCsv = () => {
    if (!data || filteredKeywords.length === 0) return;
    const headers = compare
      ? [
          'Keyword',
          'Clicks',
          'Prev Clicks',
          'Clicks Delta',
          'Impressions',
          'Prev Impressions',
          'Impressions Delta',
          'CTR (%)',
          'Avg Position',
          'Prev Position',
          'Position Delta',
        ]
      : ['Keyword', 'Clicks', 'Impressions', 'CTR (%)', 'Avg Position'];

    const lines = [headers.join(',')];
    for (const row of filteredKeywords) {
      const base = [
        csvCell(row.query),
        row.clicks,
        ...(compare ? [row.prevClicks ?? '', row.clicksDelta ?? ''] : []),
        row.impressions,
        ...(compare ? [row.prevImpressions ?? '', row.impressionsDelta ?? ''] : []),
        (row.ctr * 100).toFixed(2),
        row.position.toFixed(2),
        ...(compare
          ? [
              row.prevPosition !== null ? row.prevPosition.toFixed(2) : '',
              row.positionDelta !== null ? row.positionDelta.toFixed(2) : '',
            ]
          : []),
      ];
      lines.push(base.join(','));
    }

    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `keywords-${data.period.startDate}-to-${data.period.endDate}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (!gscEnabled) {
    return (
      <div className="dashboard">
        <div className="md-card dashboard__empty">
          <h2 style={{ marginTop: 0 }}>Google Search Console is not configured</h2>
          <p style={{ color: 'var(--md-on-surface-variant)', marginBottom: 0 }}>
            Set <code>GOOGLE_SERVICE_ACCOUNT_JSON_BASE64</code> and <code>GSC_SITE_URL</code> in
            Environment to enable keyword performance exploration.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard keywords-page">
      {/* Header & Controls */}
      <section className="md-card keywords-toolbar" aria-label="Keyword filters">
        <div className="keywords-toolbar__top">
          <div>
            <h1 className="keywords-toolbar__title">Keyword performance</h1>
            <p className="keywords-toolbar__subtitle">
              {data ? (
                <>
                  <code>{data.siteUrl}</code> · {data.period.startDate} to {data.period.endDate}
                  {data.previousPeriod
                    ? ` vs. ${data.previousPeriod.startDate} to ${data.previousPeriod.endDate}`
                    : ''}
                </>
              ) : (
                'Live Search Analytics API explorer (up to 16 months & 25,000 queries)'
              )}
            </p>
          </div>

          <div className="keywords-toolbar__ranges" role="group" aria-label="Date range">
            {RANGE_PRESETS.map((preset) => (
              <button
                key={preset.key}
                type="button"
                className="query-toggle__btn"
                data-active={rangePreset === preset.key ? 'true' : undefined}
                onClick={() => handleRangeChange(preset.key)}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {rangePreset === 'custom' ? (
          <form className="keywords-custom-range" onSubmit={handleApplyCustom}>
            <label className="keywords-field">
              <span>Start</span>
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                required
              />
            </label>
            <label className="keywords-field">
              <span>End</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                required
              />
            </label>
            <button type="submit" className="md-button md-button--filled keywords-btn-sm">
              Apply range
            </button>
          </form>
        ) : null}

        <div className="keywords-toolbar__filters">
          <label className="keywords-field">
            <span>Search type</span>
            <select
              value={searchType}
              onChange={(e) => setSearchType(e.target.value as SearchConsoleSearchType)}
            >
              <option value="web">Web</option>
              <option value="image">Image</option>
              <option value="video">Video</option>
              <option value="news">News</option>
            </select>
          </label>

          <label className="keywords-field">
            <span>Device</span>
            <select
              value={device}
              onChange={(e) => setDevice(e.target.value as SearchConsoleDevice)}
            >
              <option value="">All devices</option>
              <option value="DESKTOP">Desktop</option>
              <option value="MOBILE">Mobile</option>
              <option value="TABLET">Tablet</option>
            </select>
          </label>

          <label className="keywords-field">
            <span>Row limit</span>
            <select value={rowLimit} onChange={(e) => setRowLimit(Number(e.target.value))}>
              {ROW_LIMITS.map((limit) => (
                <option key={limit} value={limit}>
                  {limit.toLocaleString()} rows
                </option>
              ))}
            </select>
          </label>

          <form className="keywords-field keywords-field--grow" onSubmit={handleApplyPageFilter}>
            <span>Page URL contains</span>
            <div className="keywords-input-group">
              <input
                type="text"
                placeholder="e.g. /blog/ or /pricing"
                value={pageFilterInput}
                onChange={(e) => setPageFilterInput(e.target.value)}
              />
              {pageFilterInput !== appliedPageFilter ? (
                <button type="submit" className="md-button md-button--filled keywords-btn-sm">
                  Apply
                </button>
              ) : appliedPageFilter ? (
                <button
                  type="button"
                  className="md-button md-button--text keywords-btn-sm"
                  onClick={() => {
                    setPageFilterInput('');
                    setAppliedPageFilter('');
                  }}
                >
                  Clear
                </button>
              ) : null}
            </div>
          </form>

          <label className="keywords-checkbox">
            <input
              type="checkbox"
              checked={compare}
              onChange={(e) => setCompare(e.target.checked)}
            />
            <span>Compare previous period</span>
          </label>
        </div>
      </section>

      {error ? (
        <div className="source-card__error" role="alert">
          Could not load Search Console keywords: {error}
        </div>
      ) : null}

      {/* Summary KPIs + Daily Trend */}
      <section className="keywords-overview-grid" aria-label="Search summary and trend">
        <div className="keywords-kpis">
          <KpiCard
            label="Total Clicks"
            value={loading && !data ? '…' : count(data?.totals.clicks)}
            delta={
              data?.previousTotals
                ? formatPercentDelta(data.totals.clicks, data.previousTotals.clicks)
                : null
            }
            sublabel={
              data?.previousTotals ? `Prev: ${count(data.previousTotals.clicks)}` : undefined
            }
          />
          <KpiCard
            label="Total Impressions"
            value={loading && !data ? '…' : count(data?.totals.impressions)}
            delta={
              data?.previousTotals
                ? formatPercentDelta(data.totals.impressions, data.previousTotals.impressions)
                : null
            }
            sublabel={
              data?.previousTotals ? `Prev: ${count(data.previousTotals.impressions)}` : undefined
            }
          />
          <KpiCard
            label="Average CTR"
            value={loading && !data ? '…' : percentFromRatio(data?.totals.ctr, 2)}
            delta={
              data?.previousTotals
                ? formatPointsDelta(data.totals.ctr * 100, data.previousTotals.ctr * 100, 'pp')
                : null
            }
            sublabel={
              data?.previousTotals
                ? `Prev: ${percentFromRatio(data.previousTotals.ctr, 2)}`
                : undefined
            }
          />
          <KpiCard
            label="Average Position"
            value={loading && !data ? '…' : position(data?.totals.position)}
            delta={
              data?.previousTotals && data.previousTotals.position > 0
                ? formatPositionDelta(data.totals.position, data.previousTotals.position)
                : null
            }
            sublabel={
              data?.previousTotals ? `Prev: ${position(data.previousTotals.position)}` : undefined
            }
          />
        </div>

        <div className="md-card keywords-chart-card">
          <div className="keywords-chart-card__head">
            <span className="keywords-chart-card__title">Daily trend</span>
            <div className="query-toggle" role="tablist" aria-label="Chart metric">
              {(
                [
                  { key: 'clicks', label: 'Clicks' },
                  { key: 'impressions', label: 'Impressions' },
                  { key: 'ctr', label: 'CTR' },
                  { key: 'position', label: 'Position' },
                ] as const
              ).map((m) => (
                <button
                  key={m.key}
                  type="button"
                  role="tab"
                  aria-selected={chartMetric === m.key}
                  className="query-toggle__btn"
                  data-active={chartMetric === m.key ? 'true' : undefined}
                  onClick={() => setChartMetric(m.key)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <DailyTrendChart
            daily={data?.daily ?? []}
            previousDaily={compare ? (data?.previousDaily ?? null) : null}
            metric={chartMetric}
            loading={loading && !data}
          />
        </div>
      </section>

      {/* Keywords Table Card */}
      <section className="md-card keywords-table-card" aria-label="Keyword table">
        <div className="keywords-table-card__controls">
          <div className="keywords-segments" role="tablist" aria-label="Keyword opportunity views">
            <SegmentPill
              active={segment === 'all'}
              label="All"
              countNum={segmentCounts.all}
              onClick={() => handleSelectSegment('all')}
            />
            <SegmentPill
              active={segment === 'striking'}
              label="Striking distance (4–20)"
              countNum={segmentCounts.striking}
              onClick={() => handleSelectSegment('striking')}
              title="Keywords ranking positions 4–20 with at least 20 impressions"
            />
            <SegmentPill
              active={segment === 'lowCtr'}
              label="Low CTR"
              countNum={segmentCounts.lowCtr}
              onClick={() => handleSelectSegment('lowCtr')}
              title="Keywords in top 15 with ≥100 impressions and CTR under 2%"
            />
            {compare ? (
              <>
                <SegmentPill
                  active={segment === 'rising'}
                  label="Rising"
                  countNum={segmentCounts.rising}
                  onClick={() => handleSelectSegment('rising')}
                />
                <SegmentPill
                  active={segment === 'falling'}
                  label="Falling"
                  countNum={segmentCounts.falling}
                  onClick={() => handleSelectSegment('falling')}
                />
                <SegmentPill
                  active={segment === 'new'}
                  label="New"
                  countNum={segmentCounts.new}
                  onClick={() => handleSelectSegment('new')}
                />
              </>
            ) : null}
          </div>

          <div className="keywords-table-card__right">
            <div className="keywords-search">
              <input
                type="search"
                placeholder="Filter loaded keywords…"
                aria-label="Filter loaded keywords"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setPageIndex(0);
                }}
              />
              {data?.truncated && searchText.trim() && serverQueryFilter !== searchText.trim() ? (
                <button
                  type="button"
                  className="md-button md-button--text keywords-btn-sm"
                  onClick={() => setServerQueryFilter(searchText.trim())}
                  title="Query Google Search Console directly for keywords containing this text"
                >
                  Query API
                </button>
              ) : null}
              {serverQueryFilter ? (
                <button
                  type="button"
                  className="md-button md-button--text keywords-btn-sm"
                  onClick={() => {
                    setServerQueryFilter('');
                    setSearchText('');
                  }}
                >
                  Clear API filter: “{serverQueryFilter}”
                </button>
              ) : null}
            </div>

            <button
              type="button"
              className="md-button keywords-btn-sm"
              data-variant="tonal"
              disabled={filteredKeywords.length === 0}
              onClick={handleExportCsv}
            >
              Export CSV
            </button>
          </div>
        </div>

        {data?.truncated ? (
          <div className="keywords-notice">
            Showing the top {data.filters.rowLimit.toLocaleString()} keywords returned by the API.
            Increase Row limit (up to 25,000) or filter by page/query to dig deeper.
          </div>
        ) : null}

        {loading && !data ? (
          <div className="skeleton" style={{ padding: '1rem 0' }}>
            <span className="skeleton__bar skeleton__bar--wide" />
            <span className="skeleton__bar skeleton__bar--wide" />
            <span className="skeleton__bar skeleton__bar--wide" />
            <span className="skeleton__bar" />
          </div>
        ) : filteredKeywords.length === 0 ? (
          <p className="source-card__note" style={{ padding: '1rem 0' }}>
            No keywords match the current filters.
          </p>
        ) : (
          <>
            <div className="data-table__scroll">
              <table className="data-table keywords-table">
                <thead>
                  <tr>
                    <SortTh
                      label="Keyword"
                      active={sortKey === 'query'}
                      dir={sortDir}
                      onClick={() => handleSort('query')}
                    />
                    <SortTh
                      label="Clicks"
                      align="end"
                      active={sortKey === 'clicks'}
                      dir={sortDir}
                      onClick={() => handleSort('clicks')}
                    />
                    {compare ? (
                      <SortTh
                        label="Clicks Δ"
                        align="end"
                        active={sortKey === 'clicksDelta'}
                        dir={sortDir}
                        onClick={() => handleSort('clicksDelta')}
                      />
                    ) : null}
                    <SortTh
                      label="Impressions"
                      align="end"
                      active={sortKey === 'impressions'}
                      dir={sortDir}
                      onClick={() => handleSort('impressions')}
                    />
                    <SortTh
                      label="CTR"
                      align="end"
                      active={sortKey === 'ctr'}
                      dir={sortDir}
                      onClick={() => handleSort('ctr')}
                    />
                    <SortTh
                      label="Avg. Pos."
                      align="end"
                      active={sortKey === 'position'}
                      dir={sortDir}
                      onClick={() => handleSort('position')}
                    />
                    {compare ? (
                      <SortTh
                        label="Pos. Δ"
                        align="end"
                        active={sortKey === 'positionDelta'}
                        dir={sortDir}
                        onClick={() => handleSort('positionDelta')}
                      />
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((row) => (
                    <tr
                      key={row.query}
                      className="keywords-table__row"
                      data-selected={selectedQuery === row.query ? 'true' : undefined}
                      onClick={() => setSelectedQuery(row.query)}
                    >
                      <td className="keywords-table__query">
                        <button
                          type="button"
                          className="keywords-table__query-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedQuery(row.query);
                          }}
                        >
                          {row.query}
                        </button>
                        {compare && row.isNew ? <span className="keywords-badge">New</span> : null}
                      </td>
                      <td style={{ textAlign: 'end' }}>{count(row.clicks)}</td>
                      {compare ? (
                        <td style={{ textAlign: 'end' }}>
                          <SignedNumberDelta value={row.clicksDelta} />
                        </td>
                      ) : null}
                      <td style={{ textAlign: 'end' }}>{count(row.impressions)}</td>
                      <td style={{ textAlign: 'end' }}>{percentFromRatio(row.ctr, 1)}</td>
                      <td style={{ textAlign: 'end' }}>{position(row.position)}</td>
                      {compare ? (
                        <td style={{ textAlign: 'end' }}>
                          <PositionRowDelta delta={row.positionDelta} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="keywords-pagination">
              <span className="keywords-pagination__info">
                Showing {(safePage * PAGE_SIZE + 1).toLocaleString()}–
                {Math.min((safePage + 1) * PAGE_SIZE, filteredKeywords.length).toLocaleString()} of{' '}
                {filteredKeywords.length.toLocaleString()} keywords
                {loading ? ' · Refreshing…' : ''}
              </span>
              <div className="keywords-pagination__actions">
                <button
                  type="button"
                  className="md-button md-button--text keywords-btn-sm"
                  disabled={safePage <= 0}
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                >
                  Previous
                </button>
                <span className="keywords-pagination__page">
                  Page {safePage + 1} of {totalPages}
                </span>
                <button
                  type="button"
                  className="md-button md-button--text keywords-btn-sm"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPageIndex((p) => Math.min(totalPages - 1, p + 1))}
                >
                  Next
                </button>
              </div>
            </div>
          </>
        )}
      </section>

      <footer className="dashboard__footer">
        <span>
          Click any keyword to inspect its daily trend, ranking pages, devices, and countries.
          Search Console API retains up to 16 months and omits privacy-anonymized queries from
          query-level rows.
        </span>
        {data?.fetchedAt ? <span title={data.fetchedAt}>Fetched {dateTime(data.fetchedAt)}</span> : null}
      </footer>

      {/* Keyword Drilldown Drawer */}
      {selectedQuery ? (
        <KeywordDetailDrawer
          query={selectedQuery}
          detail={detail}
          loading={detailLoading}
          error={detailError}
          onClose={() => setSelectedQuery(null)}
        />
      ) : null}
    </div>
  );
}

/* ----------------------------- Subcomponents ----------------------------- */

function KpiCard({
  label,
  value,
  delta,
  sublabel,
}: {
  label: string;
  value: string;
  delta: { text: string; tone: 'up' | 'down' | 'flat' } | null;
  sublabel?: string;
}) {
  return (
    <div className="md-card keywords-kpi">
      <span className="stat__label">{label}</span>
      <div className="keywords-kpi__row">
        <span className="keywords-kpi__value">{value}</span>
        {delta ? (
          <span className="pace-pill" data-direction={delta.tone}>
            {delta.text}
          </span>
        ) : null}
      </div>
      {sublabel ? <span className="stat__hint">{sublabel}</span> : null}
    </div>
  );
}

function SegmentPill({
  active,
  label,
  countNum,
  onClick,
  title,
}: {
  active: boolean;
  label: string;
  countNum: number;
  onClick: () => void;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className="keywords-segment-pill"
      data-active={active ? 'true' : undefined}
      onClick={onClick}
      title={title}
    >
      <span>{label}</span>
      <span className="keywords-segment-pill__count">{countNum.toLocaleString()}</span>
    </button>
  );
}

function SortTh({
  label,
  align = 'start',
  active,
  dir,
  onClick,
}: {
  label: string;
  align?: 'start' | 'end';
  active: boolean;
  dir: SortDir;
  onClick: () => void;
}) {
  return (
    <th style={{ textAlign: align }}>
      <button
        type="button"
        className="keywords-sort-btn"
        data-active={active ? 'true' : undefined}
        onClick={onClick}
      >
        {label}
        {active ? <span aria-hidden="true">{dir === 'asc' ? ' ▲' : ' ▼'}</span> : null}
      </button>
    </th>
  );
}

function SignedNumberDelta({ value }: { value: number | null }) {
  if (value === null) return <span className="keywords-delta--flat">—</span>;
  if (value === 0) return <span className="keywords-delta--flat">0</span>;
  const positive = value > 0;
  return (
    <span className={positive ? 'keywords-delta--good' : 'keywords-delta--bad'}>
      {positive ? `+${count(value)}` : count(value)}
    </span>
  );
}

function PositionRowDelta({ delta }: { delta: number | null }) {
  if (delta === null) return <span className="keywords-delta--flat">—</span>;
  if (Math.abs(delta) < 0.05) return <span className="keywords-delta--flat">0.0</span>;
  // Lower position number is better (e.g. moving from 8.0 to 5.0 is delta -3.0 = improved by 3.0)
  const improved = delta < 0;
  return (
    <span className={improved ? 'keywords-delta--good' : 'keywords-delta--bad'}>
      {improved ? `▲ ${Math.abs(delta).toFixed(1)}` : `▼ ${delta.toFixed(1)}`}
    </span>
  );
}

function DailyTrendChart({
  daily,
  previousDaily,
  metric,
  loading,
}: {
  daily: SearchConsoleDailyRow[];
  previousDaily: SearchConsoleDailyRow[] | null;
  metric: ChartMetric;
  loading: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  if (loading) {
    return (
      <div className="skeleton" style={{ padding: '1rem 0' }}>
        <span className="skeleton__bar skeleton__bar--wide" style={{ height: '7rem' }} />
      </div>
    );
  }

  if (daily.length < 2) {
    return (
      <p className="source-card__note">
        {daily.length === 1
          ? `Single-day view (${daily[0].date}) — select 7d or longer to plot a multi-day trend.`
          : 'Not enough daily data points to plot a trend.'}
      </p>
    );
  }

  const width = 640;
  const height = 156;
  const padX = 8;
  const padY = 14;

  const getVal = (row: SearchConsoleDailyRow) => row[metric];
  const values = daily.map(getVal);
  const prevValues = previousDaily ? previousDaily.map(getVal) : [];
  const allVals = [...values, ...prevValues];

  const minVal = Math.min(...allVals);
  const maxVal = Math.max(...allVals);
  const span = maxVal - minVal || 1;
  const invertY = metric === 'position'; // Lower position (closer to #1) is higher on chart

  const toX = (idx: number, len: number) =>
    padX + (idx / Math.max(1, len - 1)) * (width - padX * 2);
  const toY = (val: number) => {
    const norm = (val - minVal) / span;
    const ratio = invertY ? norm : 1 - norm;
    return padY + ratio * (height - padY * 2);
  };

  const currentPath = values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${toX(i, values.length).toFixed(1)},${toY(v).toFixed(1)}`)
    .join(' ');

  const areaPath = `${currentPath} L${toX(values.length - 1, values.length).toFixed(1)},${(
    height - padY
  ).toFixed(1)} L${padX},${(height - padY).toFixed(1)} Z`;

  const prevPath =
    prevValues.length >= 2
      ? prevValues
          .map(
            (v, i) =>
              `${i === 0 ? 'M' : 'L'}${toX(i, prevValues.length).toFixed(1)},${toY(v).toFixed(1)}`,
          )
          .join(' ')
      : null;

  const handleMouseMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const relX = (event.clientX - rect.left) / rect.width;
    const idx = Math.round(relX * (daily.length - 1));
    setHoverIdx(Math.max(0, Math.min(daily.length - 1, idx)));
  };

  const hovered = hoverIdx !== null ? daily[hoverIdx] : null;
  const hoveredPrev =
    hoverIdx !== null && previousDaily && hoverIdx < previousDaily.length
      ? previousDaily[hoverIdx]
      : null;

  const formatMetric = (val: number) => {
    if (metric === 'ctr') return percentFromRatio(val, 2);
    if (metric === 'position') return position(val);
    return count(val);
  };

  return (
    <div className="keywords-chart">
      <div className="keywords-chart__legend">
        {hovered ? (
          <span>
            <strong>{hovered.date}</strong>: {formatMetric(getVal(hovered))}
            {hoveredPrev
              ? ` · Prev (${hoveredPrev.date}): ${formatMetric(getVal(hoveredPrev))}`
              : ''}
          </span>
        ) : (
          <span>
            {daily[0].date} – {daily[daily.length - 1].date}
            {prevPath ? ' · Dashed line = previous period' : ''}
          </span>
        )}
      </div>
      <svg
        ref={svgRef}
        className="keywords-chart__svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverIdx(null)}
        role="img"
        aria-label={`Daily ${metric} trend`}
      >
        <path className="keywords-chart__area" d={areaPath} />
        {prevPath ? <path className="keywords-chart__prev-line" d={prevPath} fill="none" /> : null}
        <path className="keywords-chart__line" d={currentPath} fill="none" />
        {hoverIdx !== null && hovered ? (
          <>
            <line
              className="keywords-chart__cursor"
              x1={toX(hoverIdx, daily.length)}
              y1={padY}
              x2={toX(hoverIdx, daily.length)}
              y2={height - padY}
            />
            <circle
              className="sparkline__dot"
              cx={toX(hoverIdx, daily.length)}
              cy={toY(getVal(hovered))}
              r={4}
            />
          </>
        ) : null}
      </svg>
    </div>
  );
}

function KeywordDetailDrawer({
  query,
  detail,
  loading,
  error,
  onClose,
}: {
  query: string;
  detail: KeywordDetailResponse | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}) {
  const totalDeviceClicks = (detail?.devices ?? []).reduce((s, d) => s + d.clicks, 0);

  return (
    <div
      className="keywords-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Keyword details for ${query}`}
      onClick={onClose}
    >
      <aside className="keywords-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="keywords-drawer__head">
          <div style={{ minWidth: 0 }}>
            <span className="stat__label">Keyword breakdown</span>
            <h2 className="keywords-drawer__title">{query}</h2>
            {detail ? (
              <span className="stat__hint">
                {detail.period.startDate} to {detail.period.endDate}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="md-button md-button--text keywords-btn-sm"
            onClick={onClose}
            aria-label="Close keyword details"
          >
            ✕ Close
          </button>
        </div>

        <div className="keywords-drawer__body">
          {error ? <div className="source-card__error">{error}</div> : null}

          {loading ? (
            <div className="skeleton">
              <span className="skeleton__bar skeleton__bar--wide" />
              <span className="skeleton__bar skeleton__bar--wide" />
              <span className="skeleton__bar" />
            </div>
          ) : detail ? (
            <>
              <div className="stat-row">
                <div className="stat">
                  <span className="stat__label">Clicks</span>
                  <span className="stat__value">{count(detail.totals.clicks)}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">Impressions</span>
                  <span className="stat__value">{count(detail.totals.impressions)}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">CTR</span>
                  <span className="stat__value">{percentFromRatio(detail.totals.ctr, 2)}</span>
                </div>
                <div className="stat">
                  <span className="stat__label">Avg. Pos.</span>
                  <span className="stat__value">{position(detail.totals.position)}</span>
                </div>
              </div>

              <div className="keywords-drawer__section">
                <h3 className="cf-section__title">Daily clicks</h3>
                <DailyTrendChart
                  daily={detail.daily}
                  previousDaily={null}
                  metric="clicks"
                  loading={false}
                />
              </div>

              <div className="keywords-drawer__section">
                <h3 className="cf-section__title">
                  Ranking pages ({detail.pages.length})
                </h3>
                {detail.pages.length === 0 ? (
                  <p className="source-card__note">No pages reported.</p>
                ) : (
                  <div className="data-table__scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Page</th>
                          <th style={{ textAlign: 'end' }}>Clicks</th>
                          <th style={{ textAlign: 'end' }}>Impr.</th>
                          <th style={{ textAlign: 'end' }}>Pos.</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.pages.map((p) => (
                          <tr key={p.page}>
                            <td>
                              <a
                                href={p.page}
                                target="_blank"
                                rel="noreferrer"
                                className="keywords-page-link"
                                title={p.page}
                              >
                                {shortenUrl(p.page)}
                              </a>
                            </td>
                            <td style={{ textAlign: 'end' }}>{count(p.clicks)}</td>
                            <td style={{ textAlign: 'end' }}>{count(p.impressions)}</td>
                            <td style={{ textAlign: 'end' }}>{position(p.position)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="keywords-drawer__section">
                <h3 className="cf-section__title">Devices</h3>
                {detail.devices.length === 0 ? (
                  <p className="source-card__note">No device data reported.</p>
                ) : (
                  <div className="keywords-bars">
                    {detail.devices.map((d) => {
                      const pct =
                        totalDeviceClicks > 0
                          ? Math.round((d.clicks / totalDeviceClicks) * 100)
                          : 0;
                      return (
                        <div key={d.device} className="keywords-bar-row">
                          <div className="keywords-bar-row__meta">
                            <span>{formatDevice(d.device)}</span>
                            <span>
                              {count(d.clicks)} clicks ({pct}%) · pos {position(d.position)}
                            </span>
                          </div>
                          <div className="keywords-bar-row__track">
                            <div
                              className="keywords-bar-row__fill"
                              style={{ width: `${Math.max(2, pct)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="keywords-drawer__section">
                <h3 className="cf-section__title">Top countries</h3>
                {detail.countries.length === 0 ? (
                  <p className="source-card__note">No country data reported.</p>
                ) : (
                  <div className="data-table__scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Country</th>
                          <th style={{ textAlign: 'end' }}>Clicks</th>
                          <th style={{ textAlign: 'end' }}>Impr.</th>
                          <th style={{ textAlign: 'end' }}>CTR</th>
                          <th style={{ textAlign: 'end' }}>Pos.</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.countries.slice(0, 12).map((c) => (
                          <tr key={c.country}>
                            <td>{c.country.toUpperCase()}</td>
                            <td style={{ textAlign: 'end' }}>{count(c.clicks)}</td>
                            <td style={{ textAlign: 'end' }}>{count(c.impressions)}</td>
                            <td style={{ textAlign: 'end' }}>{percentFromRatio(c.ctr, 1)}</td>
                            <td style={{ textAlign: 'end' }}>{position(c.position)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

/* ----------------------------- Helpers ----------------------------- */

function formatPercentDelta(
  current: number,
  previous: number,
): { text: string; tone: 'up' | 'down' | 'flat' } | null {
  if (previous <= 0) {
    return current > 0 ? { text: `▲ +${count(current)}`, tone: 'up' } : null;
  }
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.1) return { text: '0%', tone: 'flat' };
  return {
    text: `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(1)}%`,
    tone: pct > 0 ? 'up' : 'down',
  };
}

function formatPointsDelta(
  currentPct: number,
  previousPct: number,
  suffix: string,
): { text: string; tone: 'up' | 'down' | 'flat' } {
  const diff = currentPct - previousPct;
  if (Math.abs(diff) < 0.05) return { text: `0${suffix}`, tone: 'flat' };
  return {
    text: `${diff > 0 ? '▲' : '▼'} ${Math.abs(diff).toFixed(2)}${suffix}`,
    tone: diff > 0 ? 'up' : 'down',
  };
}

function formatPositionDelta(
  current: number,
  previous: number,
): { text: string; tone: 'up' | 'down' | 'flat' } {
  const diff = current - previous;
  if (Math.abs(diff) < 0.05) return { text: '0.0', tone: 'flat' };
  const improved = diff < 0;
  return {
    text: `${improved ? '▲' : '▼'} ${Math.abs(diff).toFixed(1)}`,
    tone: improved ? 'up' : 'down',
  };
}

function shortenUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.pathname}${parsed.search}` || '/';
  } catch {
    return raw;
  }
}

function formatDevice(device: string): string {
  const upper = device.toUpperCase();
  if (upper === 'DESKTOP') return 'Desktop';
  if (upper === 'MOBILE') return 'Mobile';
  if (upper === 'TABLET') return 'Tablet';
  return device;
}

function csvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
