import { useState } from 'react';

import type {
  AdSensePayload,
  AzurePayload,
  CloudflarePayload,
  Ga4Payload,
  OpenRouterPayload,
  SearchConsolePayload,
  SimpleAnalyticsPayload,
} from '../lib/api.js';
import {
  bytes,
  count,
  duration,
  money,
  num,
  percent,
  percentFromRatio,
  position,
  relativeTime,
} from '../lib/format.js';
import { navigate } from '../lib/router.js';
import {
  DataTable,
  SectionError,
  Sparkline,
  Stat,
  type SparklineAnnotation,
} from './SourceCard.js';

/**
 * One panel per source. These are deliberately not driven by a schema map:
 * GA4's "engagement rate" is a ratio, AdSense's earnings are money with a
 * currency code, Search Console's CTR arrives as a 0–100 percentage. Pretending
 * they share a shape would produce silently mislabelled numbers.
 */

/** Shared per-section error rendering: every panel shows what was lost. */
function sectionFailure(label: string, error: unknown) {
  const detail = typeof error === 'string' ? error : error ? String(error) : 'request failed';
  return (
    <SectionError>
      {label}: {detail}
    </SectionError>
  );
}

/* ------------------------------- Azure ------------------------------- */

export function AzurePanel({ payload }: { payload: AzurePayload }) {
  const cost = payload.sections?.cost;
  const metrics = payload.sections?.metrics;

  const resourceMetrics =
    metrics?.ok
      ? (metrics.resources ?? [])
          .filter((resource) => resource.ok)
          .flatMap((resource) =>
            (resource.metrics ?? []).map((metric) => ({
              resource: shortResource(resource.resourceId),
              metric: metric.name,
              average: metric.average === null ? '—' : count(metric.average),
            })),
          )
          .slice(0, 6)
      : [];

  return (
    <>
      <div className="stat-row">
        <Stat
          label="Billing this period"
          value={cost?.ok ? money(cost.total, cost.currency) : '—'}
          hint={payload.dataThrough ? `data through ${payload.dataThrough}` : undefined}
        />
        {cost?.ok && typeof cost.previousTotal === 'number' ? (
          <Stat
            label="Previous period"
            value={money(cost.previousTotal, cost.currency)}
            hint={deltaHint(cost.total, cost.previousTotal)}
          />
        ) : null}
      </div>

      {cost && !cost.ok ? sectionFailure('Billing', cost.error) : null}

      {resourceMetrics.length > 0 ? (
        <DataTable
          columns={[
            { key: 'resource', label: 'Resource' },
            { key: 'metric', label: 'Metric' },
            { key: 'average', label: 'Avg', align: 'end' },
          ]}
          rows={resourceMetrics.map((row) => ({
            resource: (
              <code className="mono-clip" title={row.resource}>
                {row.resource}
              </code>
            ),
            metric: row.metric,
            average: row.average,
          }))}
        />
      ) : null}

      {metrics && !metrics.ok
        ? sectionFailure('Azure Monitor', metrics.error ?? payload.errors?.metrics ?? 'metric query failed')
        : null}

      {payload.errors
        ? Object.entries(payload.errors)
            .filter(([key]) => key !== 'cost' && key !== 'metrics')
            .map(([key, error]) => (
              <SectionError key={key}>
                {key}: {error}
              </SectionError>
            ))
        : null}
    </>
  );
}

/* ----------------------------- OpenRouter ---------------------------- */

export function OpenRouterPanel({
  payload,
  annotations,
}: {
  payload: OpenRouterPayload;
  annotations?: SparklineAnnotation[];
}) {
  const credits = payload.sections?.credits;
  const key = payload.sections?.key;
  const activity = payload.sections?.activity;
  const activityRequests = activity?.ok ? (activity.requests ?? activity.totals?.requests ?? null) : null;
  const activitySeries = activity?.ok ? (activity.daily ?? activity.points ?? []) : [];

  return (
    <>
      <div className="stat-row">
        <Stat
          label="Spend to date"
          value={credits?.ok ? money(credits.totalUsage, 'USD') : '—'}
        />
        <Stat
          label="Credits remaining"
          value={credits?.ok ? money(credits.remaining, 'USD') : '—'}
          hint={credits?.ok ? `of ${money(credits.totalCredits, 'USD')}` : undefined}
        />
        <Stat
          label="Requests (window)"
          value={activity?.ok ? count(activityRequests) : '—'}
        />
      </div>

      {activitySeries.length > 0 ? (
        <Sparkline
          values={activitySeries.map((point) => point.usage)}
          dates={activitySeries.map((point) => point.date)}
          annotations={annotations}
          label="Daily OpenRouter spend"
        />
      ) : null}

      {credits && !credits.ok ? sectionFailure('Credits', credits.error) : null}
      {key && !key.ok ? sectionFailure('API key', key.error) : null}
      {activity && !activity.ok ? sectionFailure('Activity', activity.error) : null}
    </>
  );
}

/* --------------------------- Search Console --------------------------- */

type QueryWindow = 'today' | 'yesterday' | '28d';

export function SearchConsolePanel({ payload }: { payload: SearchConsolePayload }) {
  const [queryWindow, setQueryWindow] = useState<QueryWindow>('yesterday');

  if (payload.ok === false) {
    return <SectionError>Search Console: {payload.error ?? 'request failed'}</SectionError>;
  }

  const totals = payload.totals;
  const daily = payload.daily;
  const hasDailyQueries = Boolean(payload.todayQueries || payload.yesterdayQueries);
  const activeWindow: QueryWindow = hasDailyQueries ? queryWindow : '28d';
  const queryRows =
    activeWindow === 'today'
      ? (payload.todayQueries ?? [])
      : activeWindow === 'yesterday'
        ? (payload.yesterdayQueries ?? [])
        : (payload.queries ?? []);

  const rows = queryRows.slice(0, 8).map((row) => ({
    query: row.keys?.[0] ?? '—',
    clicks: count(row.clicks),
    impressions: count(row.impressions),
    ctr: percentFromRatio(row.ctr, 1),
    position: position(row.position),
  }));

  const windowLabel =
    activeWindow === 'today' ? 'today' : activeWindow === 'yesterday' ? 'yesterday' : '28d';

  const activeMetrics =
    activeWindow === 'today'
      ? daily?.today
      : activeWindow === 'yesterday'
        ? daily?.yesterday
        : totals;

  const isPending = activeWindow !== '28d' && !activeMetrics;

  return (
    <>
      {daily || hasDailyQueries ? (
        <div className="query-toggle" role="tablist" aria-label="Search performance range">
          {(
            [
              { key: 'today', label: 'Today' },
              { key: 'yesterday', label: 'Yesterday' },
              { key: '28d', label: '28d' },
            ] as const
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              aria-selected={activeWindow === option.key}
              className="query-toggle__btn"
              data-active={activeWindow === option.key ? 'true' : undefined}
              onClick={() => setQueryWindow(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="stat-row">
        <Stat
          label="Clicks"
          value={isPending ? 'Pending' : count(activeMetrics?.clicks)}
          hint={
            activeWindow === 'today'
              ? activeMetrics
                ? `Yesterday: ${count(daily?.yesterday?.clicks)} · prelim.`
                : 'GSC data lags 24–48h'
              : activeWindow === 'yesterday' && daily?.yesterdayDate
                ? daily.yesterdayDate
                : undefined
          }
        />
        <Stat
          label="Impressions"
          value={isPending ? '—' : count(activeMetrics?.impressions)}
          hint={
            activeWindow === 'today' && daily?.yesterday
              ? `Yesterday: ${count(daily.yesterday.impressions)}`
              : undefined
          }
        />
        <Stat label="CTR" value={isPending ? '—' : percentFromRatio(activeMetrics?.ctr, 1)} />
        <Stat label="Avg. position" value={isPending ? '—' : position(activeMetrics?.position)} />
      </div>

      <DataTable
        columns={[
          { key: 'query', label: `Top query (${windowLabel})` },
          { key: 'clicks', label: 'Clicks', align: 'end' },
          { key: 'impressions', label: 'Impr.', align: 'end' },
          { key: 'position', label: 'Pos.', align: 'end' },
        ]}
        rows={rows}
        emptyLabel={`No search queries reported for ${windowLabel}.`}
      />

      <div className="panel-footer-link">
        <button
          type="button"
          className="md-button md-button--text keywords-btn-sm"
          onClick={() => navigate('/keywords')}
        >
          Explore all keywords →
        </button>
      </div>
    </>
  );
}

/* -------------------------------- GA4 -------------------------------- */

type Ga4Window = 'today' | 'yesterday' | '28d';

export function Ga4Panel({ payload }: { payload: Ga4Payload }) {
  const [windowKey, setWindowKey] = useState<Ga4Window>('today');
  const daily = payload.sections?.daily;
  const totals = payload.sections?.totals;
  const topPages = payload.sections?.topPages;
  const topReferrers = payload.sections?.topReferrers;

  const hasWindowToggle = Boolean(
    daily?.ok ||
      (topPages?.ok && (topPages.yesterdayPages || topPages.pages28d)) ||
      (topReferrers?.ok && (topReferrers.yesterdayReferrers || topReferrers.referrers28d)),
  );
  const activeWindow: Ga4Window = hasWindowToggle ? windowKey : '28d';
  const windowLabel =
    activeWindow === 'today' ? 'today' : activeWindow === 'yesterday' ? 'yesterday' : '28d';

  const activeStats =
    activeWindow === 'today' && daily?.ok
      ? {
          users: daily.today.totalUsers,
          usersHint: deltaHint(daily.today.totalUsers, daily.yesterday.totalUsers),
          sessions: daily.today.sessions,
          sessionsHint: `Yesterday: ${count(daily.yesterday.sessions)}`,
          views: daily.today.screenPageViews,
          viewsHint: `Yesterday: ${count(daily.yesterday.screenPageViews)}`,
          engagement: daily.today.engagementRate ?? null,
          avgSession: daily.today.averageSessionDuration ?? null,
        }
      : activeWindow === 'yesterday' && daily?.ok
        ? {
            users: daily.yesterday.totalUsers,
            usersHint: undefined,
            sessions: daily.yesterday.sessions,
            sessionsHint: undefined,
            views: daily.yesterday.screenPageViews,
            viewsHint: undefined,
            engagement: daily.yesterday.engagementRate ?? null,
            avgSession: daily.yesterday.averageSessionDuration ?? null,
          }
        : {
            users: totals?.ok ? totals.totalUsers : null,
            usersHint: 'Last 28 days',
            sessions: totals?.ok ? totals.sessions : null,
            sessionsHint: undefined,
            views: totals?.ok ? totals.screenPageViews : null,
            viewsHint: undefined,
            engagement: totals?.ok ? totals.engagementRate : null,
            avgSession: totals?.ok ? totals.averageSessionDuration : null,
          };

  const pagesForWindow = topPages?.ok
    ? activeWindow === 'yesterday'
      ? (topPages.yesterdayPages ?? [])
      : activeWindow === '28d'
        ? (topPages.pages28d ?? [])
        : topPages.pages
    : [];

  const referrersForWindow = topReferrers?.ok
    ? activeWindow === 'yesterday'
      ? (topReferrers.yesterdayReferrers ?? [])
      : activeWindow === '28d'
        ? (topReferrers.referrers28d ?? [])
        : topReferrers.referrers
    : [];

  return (
    <>
      {hasWindowToggle ? (
        <div className="query-toggle" role="tablist" aria-label="Site traffic range">
          {(
            [
              { key: 'today', label: 'Today' },
              { key: 'yesterday', label: 'Yesterday' },
              { key: '28d', label: '28d' },
            ] as const
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              aria-selected={activeWindow === option.key}
              className="query-toggle__btn"
              data-active={activeWindow === option.key ? 'true' : undefined}
              onClick={() => setWindowKey(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="stat-row">
        <Stat label="Visitors" value={count(activeStats.users)} hint={activeStats.usersHint} />
        <Stat
          label="Sessions"
          value={count(activeStats.sessions)}
          hint={activeStats.sessionsHint}
        />
        <Stat label="Page views" value={count(activeStats.views)} hint={activeStats.viewsHint} />
        <Stat
          label="Engagement"
          value={activeStats.engagement !== null ? percentFromRatio(activeStats.engagement) : '—'}
        />
        <Stat
          label="Avg. session"
          value={activeStats.avgSession !== null ? duration(activeStats.avgSession) : '—'}
        />
      </div>

      {daily && !daily.ok ? sectionFailure('Today vs. yesterday', daily.error) : null}
      {totals && !totals.ok ? sectionFailure('Totals', totals.error) : null}

      {topPages?.ok ? (
        <DataTable
          columns={[
            { key: 'page', label: `Top page (${windowLabel})` },
            { key: 'views', label: 'Views', align: 'end' },
            { key: 'sessions', label: 'Sessions', align: 'end' },
          ]}
          rows={pagesForWindow.slice(0, 5).map((page) => ({
            page: (
              <code className="mono-clip" title={page.pagePath ?? undefined}>
                {page.pagePath ?? '—'}
              </code>
            ),
            views: count(page.screenPageViews),
            sessions: count(page.sessions),
          }))}
          emptyLabel={`No page data for ${windowLabel}.`}
        />
      ) : null}

      {topPages && !topPages.ok ? sectionFailure('Top pages', topPages.error) : null}

      {topReferrers?.ok ? (
        <DataTable
          columns={[
            { key: 'source', label: `Top referrer (${windowLabel})` },
            { key: 'sessions', label: 'Sessions', align: 'end' },
            { key: 'users', label: 'Users', align: 'end' },
          ]}
          rows={referrersForWindow.slice(0, 5).map((referrer) => ({
            source: (
              <code className="mono-clip" title={referrer.source ?? undefined}>
                {referrer.source ?? '—'}
              </code>
            ),
            sessions: count(referrer.sessions),
            users: count(referrer.totalUsers),
          }))}
          emptyLabel={`No referrer data for ${windowLabel}.`}
        />
      ) : null}

      {topReferrers && !topReferrers.ok ? sectionFailure('Top referrers', topReferrers.error) : null}
    </>
  );
}

/* ------------------------------ AdSense ------------------------------ */

type AdSenseWindow = 'today' | 'yesterday' | '30d';

export function AdSensePanel({
  payload,
  annotations,
}: {
  payload: AdSensePayload;
  annotations?: SparklineAnnotation[];
}) {
  const [windowKey, setWindowKey] = useState<AdSenseWindow>('today');
  const [showFormats, setShowFormats] = useState(false);
  const summary = payload.sections?.summary;
  const daily = payload.sections?.daily;
  const formats = payload.sections?.formats;
  const health = payload.sections?.health;
  const currency = (daily?.ok ? daily.currency : null) ?? (summary?.ok ? summary.currency : null);
  const dailyRows = daily?.ok ? (daily.rows ?? daily.days ?? []) : [];

  const activeWindow: AdSenseWindow = daily?.ok ? windowKey : '30d';
  const today = daily?.ok ? daily.today : null;
  const yesterday = daily?.ok ? daily.yesterday : null;

  const activeStats =
    activeWindow === 'today'
      ? {
          earnings: today?.estimatedEarnings ?? 0,
          earningsHint: deltaHint(today?.estimatedEarnings ?? null, yesterday?.estimatedEarnings ?? null),
          rpm: today?.rpm ?? null,
          rpmHint:
            yesterday?.rpm !== null && yesterday?.rpm !== undefined
              ? `Yesterday: ${money(yesterday.rpm, currency)}`
              : undefined,
          pageViews: today?.pageViews ?? 0,
          pageViewsHint: `Yesterday: ${count(yesterday?.pageViews ?? 0)}`,
          impressions: today?.impressions ?? 0,
          impressionsHint: `Yesterday: ${count(yesterday?.impressions ?? 0)}`,
          clicks: today?.clicks ?? 0,
          clicksHint: `Yesterday: ${count(yesterday?.clicks ?? 0)}`,
          pageViewsCtr: today?.pageViewsCtr ?? null,
          ctrHint:
            today?.impressionsCtr !== null && today?.impressionsCtr !== undefined
              ? `Impr. ${percentFromRatio(today.impressionsCtr)}`
              : yesterday?.pageViewsCtr !== null && yesterday?.pageViewsCtr !== undefined
                ? `Yesterday: ${percentFromRatio(yesterday.pageViewsCtr)}`
                : undefined,
          viewability: today?.viewability ?? null,
          viewabilityHint:
            yesterday?.viewability !== null && yesterday?.viewability !== undefined
              ? `Yesterday: ${percentFromRatio(yesterday.viewability)}`
              : undefined,
          coverage: today?.coverage ?? null,
          coverageHint:
            yesterday?.coverage !== null && yesterday?.coverage !== undefined
              ? `Yesterday: ${percentFromRatio(yesterday.coverage)}`
              : undefined,
        }
      : activeWindow === 'yesterday'
        ? {
            earnings: yesterday?.estimatedEarnings ?? 0,
            earningsHint: yesterday?.date,
            rpm: yesterday?.rpm ?? null,
            rpmHint: undefined,
            pageViews: yesterday?.pageViews ?? 0,
            pageViewsHint: undefined,
            impressions: yesterday?.impressions ?? 0,
            impressionsHint: undefined,
            clicks: yesterday?.clicks ?? 0,
            clicksHint: undefined,
            pageViewsCtr: yesterday?.pageViewsCtr ?? null,
            ctrHint:
              yesterday?.impressionsCtr !== null && yesterday?.impressionsCtr !== undefined
                ? `Impr. ${percentFromRatio(yesterday.impressionsCtr)}`
                : undefined,
            viewability: yesterday?.viewability ?? null,
            viewabilityHint: undefined,
            coverage: yesterday?.coverage ?? null,
            coverageHint: undefined,
          }
        : {
            earnings: summary?.ok ? summary.estimatedEarnings : null,
            earningsHint: 'Last 30 days',
            rpm: summary?.ok ? summary.rpm : null,
            rpmHint: undefined,
            pageViews: summary?.ok ? summary.pageViews : null,
            pageViewsHint: undefined,
            impressions: summary?.ok ? summary.impressions : null,
            impressionsHint: undefined,
            clicks: summary?.ok ? summary.clicks : null,
            clicksHint: undefined,
            pageViewsCtr: summary?.ok ? (summary.pageViewsCtr ?? null) : null,
            ctrHint:
              summary?.ok && summary.impressionsCtr !== null && summary.impressionsCtr !== undefined
                ? `Impr. ${percentFromRatio(summary.impressionsCtr)}`
                : undefined,
            viewability: summary?.ok ? (summary.viewability ?? null) : null,
            viewabilityHint: undefined,
            coverage: summary?.ok ? (summary.coverage ?? null) : null,
            coverageHint: undefined,
          };

  const healthAlerts = health?.ok && Array.isArray(health.alerts) ? health.alerts : [];
  const formatRows =
    formats?.ok && Array.isArray(formats.rows)
      ? [...formats.rows].sort(
          (a, b) => (num(b.estimatedEarnings) ?? -Infinity) - (num(a.estimatedEarnings) ?? -Infinity),
        )
      : [];
  const formatCurrency = (formats?.ok ? formats.currency : null) ?? currency;

  return (
    <>
      {daily?.ok ? (
        <div className="query-toggle" role="tablist" aria-label="Ad revenue range">
          {(
            [
              { key: 'today', label: 'Today' },
              { key: 'yesterday', label: 'Yesterday' },
              { key: '30d', label: '30d' },
            ] as const
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              aria-selected={activeWindow === option.key}
              className="query-toggle__btn"
              data-active={activeWindow === option.key ? 'true' : undefined}
              onClick={() => setWindowKey(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      {healthAlerts.length > 0 ? (
        <div className="health-chips" role="status" aria-label="AdSense health warnings">
          {healthAlerts.map((alert) => (
            <span
              key={alert.code}
              className="health-chip"
              data-severity={alert.severity}
              title={alert.detail}
            >
              <span aria-hidden="true">⚠</span>
              {alert.label}
            </span>
          ))}
        </div>
      ) : null}

      <div className="stat-row">
        <Stat
          label="Revenue"
          value={money(activeStats.earnings, currency)}
          hint={activeStats.earningsHint}
        />
        <Stat
          label="RPM"
          value={money(activeStats.rpm, currency)}
          hint={activeStats.rpmHint}
        />
        <Stat
          label="Page views"
          value={count(activeStats.pageViews)}
          hint={activeStats.pageViewsHint}
        />
        <Stat
          label="Impressions"
          value={count(activeStats.impressions)}
          hint={activeStats.impressionsHint}
        />
        <Stat
          label="Clicks"
          value={count(activeStats.clicks)}
          hint={activeStats.clicksHint}
        />
        <Stat
          label="CTR"
          value={percentFromRatio(activeStats.pageViewsCtr)}
          hint={activeStats.ctrHint}
        />
        <Stat
          label="Viewability"
          value={percentFromRatio(activeStats.viewability)}
          hint={activeStats.viewabilityHint}
        />
        <Stat
          label="Coverage"
          value={percentFromRatio(activeStats.coverage)}
          hint={activeStats.coverageHint}
        />
      </div>

      {daily?.ok && dailyRows.length > 0 ? (
        <Sparkline
          values={dailyRows.map((day) => day.estimatedEarnings ?? 0)}
          dates={dailyRows.map((day) => day.date)}
          annotations={annotations}
          label="Daily estimated earnings"
        />
      ) : null}

      {formats?.ok ? (
        <div className="adsense-formats">
          <button
            type="button"
            className="adsense-formats__toggle"
            aria-expanded={showFormats}
            onClick={() => setShowFormats((open) => !open)}
          >
            <span>
              {showFormats ? '▾' : '▸'} Ad formats ({formats.windowDays}d)
            </span>
            <span className="adsense-formats__count">{formatRows.length}</span>
          </button>
          {showFormats ? (
            <DataTable
              columns={[
                { key: 'format', label: 'Format' },
                { key: 'platform', label: 'Platform' },
                { key: 'rev', label: 'Rev', align: 'end' },
                { key: 'share', label: 'Share', align: 'end' },
                { key: 'rpm', label: 'RPM', align: 'end' },
                { key: 'ctr', label: 'CTR', align: 'end' },
                { key: 'viewability', label: 'Viewability', align: 'end' },
              ]}
              rows={formatRows.map((row) => ({
                format: row.format ?? '—',
                platform: row.platform ?? '—',
                rev: money(row.estimatedEarnings, formatCurrency),
                share: percentFromRatio(row.shareRatio),
                rpm: money(row.impressionsRpm, formatCurrency),
                ctr: percentFromRatio(row.impressionsCtr),
                viewability: percentFromRatio(row.viewability),
              }))}
              emptyLabel="No ad format data reported for this window."
            />
          ) : null}
        </div>
      ) : null}

      {formats && !formats.ok ? sectionFailure('Ad formats (7d)', formats.error) : null}
      {summary && !summary.ok ? sectionFailure('Summary', summary.error) : null}
      {daily && !daily.ok ? sectionFailure('Daily trend', daily.error) : null}
    </>
  );
}

/* --------------------------- Simple Analytics ------------------------- */

export function SimpleAnalyticsPanel({
  payload,
  annotations,
}: {
  payload: SimpleAnalyticsPayload;
  annotations?: SparklineAnnotation[];
}) {
  const summary = payload.sections?.summary;
  const daily = payload.sections?.daily;

  return (
    <>
      <div className="stat-row">
        <Stat label="Visitors" value={summary?.ok ? count(summary.visitors) : '—'} />
        <Stat label="Page views" value={summary?.ok ? count(summary.pageviews) : '—'} />
        <Stat
          label="Time on page"
          value={summary?.ok ? duration(summary.secondsOnPage) : '—'}
        />
      </div>

      {daily?.ok ? (
        <Sparkline
          values={daily.days.map((day) => day.pageviews)}
          dates={daily.days.map((day) => day.date)}
          annotations={annotations}
          label="Daily page views"
        />
      ) : null}

      {summary && !summary.ok ? sectionFailure('Summary', summary.error) : null}
      {daily && !daily.ok ? sectionFailure('Daily trend', daily.error) : null}
    </>
  );
}

/* ----------------------------- Cloudflare ---------------------------- */

type CloudflareTrafficWindow = 'today' | 'yesterday' | '28d';

export function CloudflarePanel({
  payload,
  annotations,
}: {
  payload: CloudflarePayload;
  annotations?: SparklineAnnotation[];
}) {
  const [windowKey, setWindowKey] = useState<CloudflareTrafficWindow>('today');
  const traffic = payload.sections?.traffic;
  const waf = payload.sections?.waf;
  const webAnalytics = payload.sections?.webAnalytics;
  const workers = payload.sections?.workers;
  const pages = payload.sections?.pages;

  const activeTraffic = traffic?.ok
    ? windowKey === 'today'
      ? traffic.today
      : windowKey === 'yesterday'
        ? traffic.yesterday
        : traffic.totals
    : null;

  const activeWebAnalytics = webAnalytics?.ok
    ? windowKey === 'today'
      ? webAnalytics.today
      : windowKey === 'yesterday'
        ? webAnalytics.yesterday
        : webAnalytics.totals
    : null;

  const hasDailyWebAnalyticsReferrers = Boolean(
    webAnalytics?.ok &&
      (Array.isArray(webAnalytics.todayReferrers) ||
        Array.isArray(webAnalytics.yesterdayReferrers)),
  );

  const activeWebAnalyticsReferrers = webAnalytics?.ok
    ? !hasDailyWebAnalyticsReferrers || windowKey === '28d'
      ? webAnalytics.referrers
      : windowKey === 'today'
        ? (webAnalytics.todayReferrers ?? [])
        : (webAnalytics.yesterdayReferrers ?? [])
    : [];

  const referrersWindowLabel =
    !hasDailyWebAnalyticsReferrers || windowKey === '28d'
      ? `${webAnalytics?.ok ? webAnalytics.windowDays : 28}d`
      : windowKey;

  const showWindowToggle = Boolean(traffic?.ok || webAnalytics?.ok);
  const wafRules = waf?.ok && Array.isArray(waf.byRule) ? waf.byRule : [];
  const wafAsns = waf?.ok && Array.isArray(waf.topAsns) ? waf.topAsns : [];

  const wafFallbackRows = waf?.ok
    ? [
        ...waf.byAction.slice(0, 5).map((entry) => ({
          kind: 'Action',
          label: entry.action,
          events: count(entry.count),
        })),
        ...waf.bySource.slice(0, 5).map((entry) => ({
          kind: 'Source',
          label: entry.source,
          events: count(entry.count),
        })),
      ]
    : [];

  const hasInfra = Boolean(workers || pages);

  return (
    <>
      {showWindowToggle ? (
        <div className="query-toggle" role="tablist" aria-label="Cloudflare range">
          {(
            [
              { key: 'today', label: 'Today' },
              { key: 'yesterday', label: 'Yesterday' },
              { key: '28d', label: '28d' },
            ] as const
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              aria-selected={windowKey === option.key}
              className="query-toggle__btn"
              data-active={windowKey === option.key ? 'true' : undefined}
              onClick={() => setWindowKey(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="cf-grid">
        {traffic ? (
          <div className="cf-section">
            <h3 className="cf-section__title">Edge traffic &amp; CDN</h3>
            {traffic.ok ? (
              <>
                <div className="stat-row">
                  <Stat
                    label="Requests"
                    value={activeTraffic ? count(activeTraffic.requests) : '—'}
                    hint={
                      windowKey === 'today' && traffic.yesterday
                        ? deltaHint(traffic.today?.requests ?? null, traffic.yesterday.requests)
                        : windowKey === '28d'
                          ? 'Last 28 days'
                          : undefined
                    }
                  />
                  <Stat
                    label="Cache hit"
                    value={activeTraffic ? percentFromRatio(activeTraffic.cacheHitRatio) : '—'}
                    hint={activeTraffic ? `${count(activeTraffic.cachedRequests)} cached` : undefined}
                  />
                  <Stat
                    label="Bandwidth"
                    value={activeTraffic ? bytes(activeTraffic.bytes) : '—'}
                  />
                  <Stat
                    label="Unique IPs"
                    value={activeTraffic ? count(activeTraffic.uniques) : '—'}
                  />
                  <Stat
                    label="4xx / 5xx"
                    value={
                      activeTraffic
                        ? `${count(activeTraffic.errors4xx)} / ${count(activeTraffic.errors5xx)}`
                        : '—'
                    }
                  />
                  <Stat
                    label="Threats"
                    value={activeTraffic ? count(activeTraffic.threats) : '—'}
                  />
                </div>

                {traffic.daily.length > 0 ? (
                  <Sparkline
                    values={traffic.daily.map((day) => day.requests)}
                    dates={traffic.daily.map((day) => day.date)}
                    annotations={annotations}
                    label="Daily Cloudflare requests"
                  />
                ) : null}
              </>
            ) : (
              sectionFailure('Edge traffic', traffic.error)
            )}
          </div>
        ) : null}

        {webAnalytics ? (
          <div className="cf-section">
            <h3 className="cf-section__title">
              Web Analytics
              {webAnalytics.ok && webAnalytics.hosts.length > 0
                ? ` · ${webAnalytics.hosts.join(', ')}`
                : ''}
            </h3>
            {webAnalytics.ok ? (
              <>
                <div className="stat-row">
                  <Stat
                    label="Visits"
                    value={activeWebAnalytics ? count(activeWebAnalytics.visits) : '—'}
                    hint={
                      windowKey === 'today' && webAnalytics.yesterday
                        ? deltaHint(webAnalytics.today?.visits ?? null, webAnalytics.yesterday.visits)
                        : windowKey === '28d'
                          ? `Last ${webAnalytics.windowDays} days`
                          : undefined
                    }
                  />
                  <Stat
                    label="Page loads"
                    value={activeWebAnalytics ? count(activeWebAnalytics.pageViews) : '—'}
                    hint={
                      windowKey === 'today' && webAnalytics.yesterday
                        ? deltaHint(
                            webAnalytics.today?.pageViews ?? null,
                            webAnalytics.yesterday.pageViews,
                          )
                        : undefined
                    }
                  />
                </div>

                {webAnalytics.daily.length > 0 ? (
                  <Sparkline
                    values={webAnalytics.daily.map((day) => day.visits)}
                    dates={webAnalytics.daily.map((day) => day.date)}
                    annotations={annotations}
                    label="Daily Cloudflare visits"
                  />
                ) : null}

                <DataTable
                  columns={[
                    { key: 'host', label: `Top referrers (${referrersWindowLabel})` },
                    { key: 'visits', label: 'Visits', align: 'end' },
                    { key: 'pageViews', label: 'Loads', align: 'end' },
                  ]}
                  rows={activeWebAnalyticsReferrers.slice(0, 8).map((ref) => ({
                    host: (
                      <code className="mono-clip" title={ref.host}>
                        {ref.host}
                      </code>
                    ),
                    visits: count(ref.visits),
                    pageViews: count(ref.pageViews),
                  }))}
                  emptyLabel={`No Web Analytics referrers recorded for ${referrersWindowLabel}.`}
                />
              </>
            ) : (
              sectionFailure('Web Analytics', webAnalytics.error)
            )}
          </div>
        ) : null}

        {waf ? (
          <div className="cf-section">
            <h3 className="cf-section__title">WAF security ({waf.ok ? `${waf.windowHours}h` : '24h'})</h3>
            {waf.ok ? (
              <>
                <div className="stat-row">
                  <Stat
                    label="WAF events"
                    value={count(waf.totalEvents)}
                    hint={
                      waf.totalEvents === 0
                        ? 'No firewall events in window'
                        : waf.byAction[0]
                          ? `${count(waf.byAction[0].count)} ${waf.byAction[0].action}`
                          : undefined
                    }
                  />
                  {wafAsns[0] ? (
                    <Stat
                      label="Top blocked source"
                      value={wafAsns[0].country}
                      hint={wafAsns[0].asn}
                    />
                  ) : null}
                </div>

                {waf.totalEvents > 0 && wafRules.length > 0 ? (
                  <DataTable
                    columns={[
                      { key: 'rule', label: 'Rule' },
                      { key: 'action', label: 'Action' },
                      { key: 'events', label: 'Events', align: 'end' },
                    ]}
                    rows={wafRules.slice(0, 8).map((rule) => ({
                      rule: (
                        <span className="mono-clip" title={rule.description}>
                          {rule.description}
                        </span>
                      ),
                      action: (
                        <code className="mono-clip" title={rule.action}>
                          {rule.action}
                        </code>
                      ),
                      events: count(rule.count),
                    }))}
                  />
                ) : waf.totalEvents > 0 ? (
                  <DataTable
                    columns={[
                      { key: 'kind', label: 'Type' },
                      { key: 'label', label: 'Action / Source' },
                      { key: 'events', label: 'Events', align: 'end' },
                    ]}
                    rows={wafFallbackRows.map((row) => ({
                      kind: row.kind,
                      label: (
                        <code className="mono-clip" title={row.label}>
                          {row.label}
                        </code>
                      ),
                      events: row.events,
                    }))}
                  />
                ) : null}

                {wafAsns.length > 0 ? (
                  <DataTable
                    columns={[
                      { key: 'asn', label: 'Top blocked networks' },
                      { key: 'country', label: 'Country' },
                      { key: 'events', label: 'Events', align: 'end' },
                    ]}
                    rows={wafAsns.slice(0, 5).map((entry) => ({
                      asn: (
                        <span className="mono-clip" title={entry.asn}>
                          {entry.asn}
                        </span>
                      ),
                      country: <code>{entry.country}</code>,
                      events: count(entry.count),
                    }))}
                  />
                ) : null}
              </>
            ) : (
              sectionFailure('WAF', waf.error)
            )}
          </div>
        ) : null}
      </div>

      {hasInfra ? (
        <div className="cf-infra-grid">
          {workers ? (
            <div className="cf-section">
              <h3 className="cf-section__title">Workers ({workers.ok ? `${workers.windowDays}d` : '7d'})</h3>
              {workers.ok ? (
                <>
                  <div className="stat-row">
                    <Stat label="Requests" value={count(workers.totals.requests)} />
                    <Stat label="Errors" value={count(workers.totals.errors)} />
                    <Stat label="Error rate" value={percentFromRatio(workers.totals.errorRate)} />
                  </div>
                  <DataTable
                    columns={[
                      { key: 'script', label: 'Script' },
                      { key: 'requests', label: 'Requests', align: 'end' },
                      { key: 'errors', label: 'Errors', align: 'end' },
                      { key: 'cpu', label: 'p99 CPU', align: 'end' },
                    ]}
                    rows={workers.scripts.map((script) => ({
                      script: (
                        <code className="mono-clip" title={script.scriptName}>
                          {script.scriptName}
                        </code>
                      ),
                      requests: count(script.requests),
                      errors: count(script.errors),
                      cpu: script.cpuTimeP99Ms !== null ? `${script.cpuTimeP99Ms.toFixed(1)} ms` : '—',
                    }))}
                    emptyLabel="No Worker invocations in the last 7 days."
                  />
                </>
              ) : (
                sectionFailure('Workers', workers.error)
              )}
            </div>
          ) : null}

          {pages ? (
            <div className="cf-section">
              <h3 className="cf-section__title">Pages deployments</h3>
              {pages.ok ? (
                <DataTable
                  columns={[
                    { key: 'project', label: 'Project' },
                    { key: 'status', label: 'Status' },
                    { key: 'branch', label: 'Branch' },
                    { key: 'deployed', label: 'Deployed', align: 'end' },
                  ]}
                  rows={pages.projects.map((project) => ({
                    project: (
                      <code className="mono-clip" title={project.name}>
                        {project.name}
                      </code>
                    ),
                    status: project.latestDeployment?.status ?? '—',
                    branch: project.latestDeployment?.branch ?? project.productionBranch ?? '—',
                    deployed: project.latestDeployment?.createdAt
                      ? relativeTime(project.latestDeployment.createdAt)
                      : '—',
                  }))}
                  emptyLabel="No Cloudflare Pages projects found."
                />
              ) : (
                sectionFailure('Pages', pages.error)
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/* ------------------------------ helpers ------------------------------ */

/** `/subscriptions/xxx/resourceGroups/rg/providers/.../sites/name` → `name` */
function shortResource(resourceId: string): string {
  const parts = resourceId.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? resourceId;
}

function deltaHint(current: number | null, previous: number | null): string | undefined {
  const now = num(current);
  const before = num(previous);
  if (now === null || before === null || before === 0) return undefined;
  const change = ((now - before) / before) * 100;
  const arrow = change >= 0 ? '▲' : '▼';
  return `${arrow} ${percent(Math.abs(change), 0)} vs previous`;
}
