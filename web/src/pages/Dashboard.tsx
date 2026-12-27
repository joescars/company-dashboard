import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  type AdSensePayload,
  type Annotation,
  type AnnotationCategory,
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
  type SourcesSummary,
  createAnnotation,
  deleteAnnotation,
  fetchAnnotations,
  fetchHistory,
  fetchSource,
  fetchSourcesSummary,
  refreshSource,
} from '../lib/api.js';
import { count, dateTime, money, num, percentFromRatio, relativeTime } from '../lib/format.js';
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

const ANNOTATION_CATEGORIES: { value: AnnotationCategory; label: string }[] = [
  { value: 'general', label: 'General' },
  { value: 'ads', label: 'Ads' },
  { value: 'seo', label: 'SEO' },
  { value: 'security', label: 'Security' },
  { value: 'infra', label: 'Infra' },
];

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
  const [summaryData, setSummaryData] = useState<SourcesSummary | null>(null);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [notesOpen, setNotesOpen] = useState(false);
  const [noteDate, setNoteDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [noteLabel, setNoteLabel] = useState('');
  const [noteCategory, setNoteCategory] = useState<AnnotationCategory>('general');
  const [noteText, setNoteText] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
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

  const loadSummary = useCallback(() => {
    fetchSourcesSummary(paceBaseline)
      .then((data) => {
        if (mounted.current) setSummaryData(data);
      })
      .catch(() => {
        // Keep the previous summary on transient errors; source cards surface details.
      });
  }, [paceBaseline]);

  // Load saved date annotations once on mount.
  useEffect(() => {
    const controller = new AbortController();
    fetchAnnotations(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setAnnotations(items);
      })
      .catch(() => {
        // Annotations are optional chrome; never block the dashboard.
      });
    return () => controller.abort();
  }, []);

  // Re-fetch the unified summary whenever enabled sources or pace baseline change.
  useEffect(() => {
    if (enabledSources.length === 0) {
      setSummaryData(null);
      return;
    }
    const controller = new AbortController();
    fetchSourcesSummary(paceBaseline, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setSummaryData(data);
      })
      .catch(() => {
        // Handled silently; cards still render independently.
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paceBaseline, enabledSources.map((source) => source.key).join(',')]);

  // Initial read is local-only: it returns the most recent stored snapshot and
  // never calls a provider, so opening the page costs nothing upstream.
  useEffect(() => {
    if (enabledSources.length === 0) {
      return;
    }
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
        loadSummary();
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
    [csrfToken, loadSummary],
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

  const trafficQuality = useMemo(
    () => buildTrafficQuality(config, states),
    [config, states],
  );
  const baselineShortLabel = paceBaseline === '7d' ? 'same time 7d ago' : 'same time yest.';

  const handleAddAnnotation = async (event: React.FormEvent) => {
    event.preventDefault();
    const label = noteLabel.trim();
    if (!label) {
      setNoteError('Enter a short label for this note.');
      return;
    }
    setNoteBusy(true);
    setNoteError(null);
    try {
      const created = await createAnnotation(csrfToken, {
        date: noteDate,
        label,
        category: noteCategory,
        notes: noteText.trim() || undefined,
      });
      setAnnotations((prev) =>
        [created, ...prev].sort((a, b) =>
          a.date === b.date ? b.id - a.id : b.date.localeCompare(a.date),
        ),
      );
      setNoteLabel('');
      setNoteText('');
    } catch (error) {
      setNoteError((error as Error).message);
    } finally {
      setNoteBusy(false);
    }
  };

  const handleDeleteAnnotation = async (id: number) => {
    setNoteError(null);
    try {
      await deleteAnnotation(csrfToken, id);
      setAnnotations((prev) => prev.filter((entry) => entry.id !== id));
    } catch (error) {
      setNoteError((error as Error).message);
    }
  };

  const summaryItems = useMemo(
    () => (summaryData?.items ?? []).filter((item) => item.key !== 'aiSpend'),
    [summaryData],
  );
  const monthSummary = summaryData?.month ?? null;
  const projectedSummary = useMemo(() => {
    const projected = monthSummary?.projected;
    if (!projected || !monthSummary) return null;
    if (projected.adRevenue === null && projected.net === null) return null;
    const ads = states.adsense?.envelope?.data as AdSensePayload | null | undefined;
    const currency =
      (ads?.sections?.mtd?.ok ? ads.sections.mtd.currency : null) ??
      (ads?.sections?.daily?.ok ? ads.sections.daily.currency : null) ??
      (ads?.sections?.summary?.ok ? ads.sections.summary.currency : null) ??
      'USD';
    const parts = [
      projected.adRevenue !== null ? `${money(projected.adRevenue, currency)} ad rev` : null,
      projected.net !== null
        ? `${projected.net >= 0 ? '+' : ''}${money(projected.net, currency)} net`
        : null,
    ].filter(Boolean);
    if (parts.length === 0) return null;
    return {
      text: `Est. EOM: ${parts.join(' · ')}`,
      tooltip: `Linear run-rate projection using ${monthSummary.dayOfMonth}/${monthSummary.daysInMonth} days elapsed (${monthSummary.pct}%): MTD × (${monthSummary.daysInMonth} / ${monthSummary.dayOfMonth})`,
    };
  }, [monthSummary, states.adsense]);

  return (
    <div className="dashboard">
      {enabledSources.length > 0 ? (
        <div className="dashboard__toolbar">
          <button
            type="button"
            className="md-button md-button--outlined annotations-toggle"
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen((open) => !open)}
          >
            Notes{annotations.length > 0 ? ` (${annotations.length})` : ''}
          </button>
        </div>
      ) : null}

      {notesOpen ? (
        <section className="md-card annotations-drawer" aria-label="Chart event annotations">
          <div className="annotations-drawer__head">
            <div>
              <h2 className="annotations-drawer__title">Notes &amp; annotations</h2>
              <p className="annotations-drawer__subtitle">
                Date markers appear as dashed vertical lines on matching daily sparklines.
              </p>
            </div>
            <button
              type="button"
              className="md-button md-button--text"
              onClick={() => setNotesOpen(false)}
            >
              Close
            </button>
          </div>

          <form className="annotations-form" onSubmit={(event) => void handleAddAnnotation(event)}>
            <label className="annotations-field">
              <span>Date</span>
              <input
                type="date"
                value={noteDate}
                onChange={(event) => setNoteDate(event.target.value)}
                required
              />
            </label>
            <label className="annotations-field annotations-field--grow">
              <span>Label</span>
              <input
                type="text"
                maxLength={80}
                placeholder="e.g. Launched new ad layout"
                value={noteLabel}
                onChange={(event) => setNoteLabel(event.target.value)}
                required
              />
            </label>
            <label className="annotations-field">
              <span>Category</span>
              <select
                value={noteCategory}
                onChange={(event) => setNoteCategory(event.target.value as AnnotationCategory)}
              >
                {ANNOTATION_CATEGORIES.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="annotations-field annotations-field--wide">
              <span>Details (optional)</span>
              <input
                type="text"
                maxLength={300}
                placeholder="Optional context"
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
              />
            </label>
            <button className="md-button" type="submit" disabled={noteBusy}>
              {noteBusy ? 'Adding…' : 'Add note'}
            </button>
          </form>

          {noteError ? (
            <p role="alert" className="source-card__error source-card__error--inline">
              {noteError}
            </p>
          ) : null}

          {annotations.length === 0 ? (
            <p className="source-card__note">No annotations yet.</p>
          ) : (
            <ul className="annotations-list">
              {annotations.map((entry) => (
                <li key={entry.id} className="annotations-list__item">
                  <div className="annotations-list__meta">
                    <span className="annotations-list__date">{entry.date}</span>
                    <span className="annotations-badge" data-category={entry.category}>
                      {entry.category}
                    </span>
                    <strong className="annotations-list__label">{entry.label}</strong>
                    {entry.notes ? (
                      <span className="annotations-list__notes">{entry.notes}</span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="md-button md-button--text annotations-list__delete"
                    onClick={() => void handleDeleteAnnotation(entry.id)}
                    aria-label={`Delete annotation ${entry.label}`}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {summaryItems.length > 0 && monthSummary ? (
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
            {summaryItems.map((item) => {
              const compactHint = item.pace
                ? `${item.pace.yesterdayValue} ${baselineShortLabel}${
                    item.hint ? ` · ${item.hint.replace(' full yesterday', ' yest.')}` : ''
                  }`
                : item.hint;
              const shortMtdLabel = item.mtd
                ? item.mtd.label.replace(/\s*\(\d+d\)$/, '')
                : null;
              return (
                <div className="unified-strip__cell" key={item.key}>
                  <div className="unified-strip__today">
                    {item.pace ? (
                      <PaceCookieBadge
                        direction={item.pace.direction}
                        deltaText={item.pace.deltaText}
                        label={`${item.fullLabel}: ${item.pace.deltaText}`}
                        tooltip={item.pace.tooltip ?? undefined}
                      />
                    ) : null}
                    <div className="summary-strip__body">
                      <span className="summary-strip__label">{item.fullLabel}</span>
                      <span className="summary-strip__value">{item.value}</span>
                      {compactHint ? (
                        <span
                          className="summary-strip__hint"
                          title={item.pace?.tooltip ?? undefined}
                        >
                          {compactHint}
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
                </div>
              );
            })}
          </div>

          <div className="unified-strip__footer">
            <div className="unified-strip__footer-left">
              <span className="unified-strip__month-pill">
                {monthSummary.label} · Day {monthSummary.dayOfMonth} of {monthSummary.daysInMonth}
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
              <span>{monthSummary.pct}% through month</span>
            </div>
            <div className="unified-strip__footer-right">
              {projectedSummary ? (
                <span className="unified-strip__eom" title={projectedSummary.tooltip}>
                  {projectedSummary.text}
                </span>
              ) : null}
              {monthSummary.net ? (
                <span
                  className="unified-strip__net"
                  data-negative={monthSummary.net.negative ? 'true' : undefined}
                  title={monthSummary.net.tooltip ?? undefined}
                >
                  Net MTD: {monthSummary.net.value} ({monthSummary.net.breakdown})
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
                  {renderPanel(key, state?.envelope?.data, annotations)}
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

/* ---------------------- M3 Expressive pace badge ---------------------- */

const COOKIE_BADGE_PATH = (() => {
  const cx = 32;
  const cy = 32;
  const radius = 28.5;
  const amp = 2.8;
  const lobes = 10;
  const steps = 120;
  const parts: string[] = [];
  for (let i = 0; i < steps; i++) {
    const a = (2 * Math.PI * i) / steps;
    const r = radius + amp * Math.cos(lobes * a);
    const x = (cx + r * Math.cos(a)).toFixed(2);
    const y = (cy + r * Math.sin(a)).toFixed(2);
    parts.push(`${i === 0 ? 'M' : 'L'}${x} ${y}`);
  }
  return `${parts.join(' ')} Z`;
})();

function PaceCookieBadge({
  direction,
  deltaText,
  label,
  tooltip,
}: {
  direction: 'up' | 'down' | 'flat';
  deltaText: string;
  label: string;
  tooltip?: string;
}) {
  const pct = deltaText.replace(/^[▲▼↑↓+\-\s]+/, '').trim() || deltaText;

  return (
    <div
      className="pace-cookie"
      data-direction={direction}
      role="img"
      aria-label={label}
      title={tooltip}
    >
      <svg className="pace-cookie__bg" viewBox="0 0 64 64" width={64} height={64} aria-hidden="true">
        <path className="pace-cookie__shape" d={COOKIE_BADGE_PATH} />
      </svg>
      <div className="pace-cookie__content">
        {direction === 'up' || direction === 'down' ? (
          <svg
            className="pace-cookie__arrow"
            viewBox="0 0 16 16"
            width={13}
            height={13}
            aria-hidden="true"
          >
            {direction === 'up' ? (
              <path
                d="M8 13V3M3.5 7.5L8 3l4.5 4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <path
                d="M8 3v10M3.5 8.5L8 13l4.5-4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </svg>
        ) : null}
        <span className="pace-cookie__pct">{pct}</span>
      </div>
    </div>
  );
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
function renderPanel(key: SourceKey, payload: unknown, annotations: Annotation[]) {
  if (!payload) return null;
  switch (key) {
    case 'ga4':
      return <Ga4Panel payload={payload as Ga4Payload} />;
    case 'adsense':
      return <AdSensePanel payload={payload as AdSensePayload} annotations={annotations} />;
    case 'searchConsole':
      return <SearchConsolePanel payload={payload as SearchConsolePayload} />;
    case 'azure':
      return <AzurePanel payload={payload as AzurePayload} />;
    case 'openrouter':
      return <OpenRouterPanel payload={payload as OpenRouterPayload} annotations={annotations} />;
    case 'simpleAnalytics':
      return (
        <SimpleAnalyticsPanel
          payload={payload as SimpleAnalyticsPayload}
          annotations={annotations}
        />
      );
    case 'cloudflare':
      return (
        <CloudflarePanel payload={payload as CloudflarePayload} annotations={annotations} />
      );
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
