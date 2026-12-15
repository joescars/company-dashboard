import { useState } from 'react';

import type {
  AdSensePayload,
  AzurePayload,
  Ga4Payload,
  OpenRouterPayload,
  SearchConsolePayload,
  SimpleAnalyticsPayload,
} from '../lib/api.js';
import {
  count,
  duration,
  money,
  num,
  percent,
  percentFromRatio,
  position,
} from '../lib/format.js';
import { DataTable, SectionError, Sparkline, Stat } from './SourceCard.js';

/**
 * One panel per source. These are deliberately not driven by a schema map:
 * GA4's "engagement rate" is a ratio, AdSense's earnings are money with a
 * currency code, Search Console's CTR arrives as a 0–100 percentage. Pretending
 * they share a shape would produce silently mislabelled numbers.
 */

/** Shared per-section error rendering: every panel shows what was lost. */
function sectionFailure(label: string, error: string) {
  return <SectionError>{label}: {error}</SectionError>;
}

/* ------------------------------- Azure ------------------------------- */

export function AzurePanel({ payload }: { payload: AzurePayload }) {
  const cost = payload.sections?.cost;
  const metrics = payload.sections?.metrics;

  const resourceMetrics =
    metrics?.ok
      ? metrics.resources
          .filter((resource) => resource.ok)
          .flatMap((resource) =>
            resource.metrics.map((metric) => ({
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
            resource: <code className="mono-clip">{row.resource}</code>,
            metric: row.metric,
            average: row.average,
          }))}
        />
      ) : null}

      {metrics && !metrics.ok ? sectionFailure('Azure Monitor', metrics.error) : null}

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

export function OpenRouterPanel({ payload }: { payload: OpenRouterPayload }) {
  const credits = payload.sections?.credits;
  const key = payload.sections?.key;
  const activity = payload.sections?.activity;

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
          value={activity?.ok ? count(activity.totals.requests) : '—'}
        />
      </div>

      {activity?.ok ? (
        <Sparkline
          values={activity.points.map((point) => point.usage)}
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

  return (
    <>
      {daily ? (
        <div className="stat-row">
          <Stat
            label="Today (clicks)"
            value={daily.today ? count(daily.today.clicks) : 'Pending'}
            hint={
              daily.today
                ? `${count(daily.today.impressions)} impr. · prelim.`
                : 'GSC data lags 24–48h'
            }
          />
          <Stat
            label="Yesterday (clicks)"
            value={daily.yesterday ? count(daily.yesterday.clicks) : 'Pending'}
            hint={
              daily.yesterday
                ? `${count(daily.yesterday.impressions)} impr. · pos ${position(daily.yesterday.position)}`
                : daily.latest
                  ? `Latest (${daily.latest.date}): ${count(daily.latest.clicks)} clicks`
                  : 'Waiting on GSC'
            }
          />
        </div>
      ) : null}

      <div className="stat-row">
        <Stat label="28d clicks" value={count(totals?.clicks)} />
        <Stat label="28d impressions" value={count(totals?.impressions)} />
        <Stat label="CTR" value={percentFromRatio(totals?.ctr, 1)} />
        <Stat label="Avg. position" value={position(totals?.position)} />
      </div>

      {hasDailyQueries ? (
        <div className="query-toggle" role="tablist" aria-label="Top queries range">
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
    </>
  );
}

/* -------------------------------- GA4 -------------------------------- */

export function Ga4Panel({ payload }: { payload: Ga4Payload }) {
  const daily = payload.sections?.daily;
  const totals = payload.sections?.totals;
  const topPages = payload.sections?.topPages;
  const topReferrers = payload.sections?.topReferrers;

  return (
    <>
      {daily?.ok ? (
        <div className="stat-row">
          <Stat
            label="Visitors today"
            value={count(daily.today.totalUsers)}
            hint={deltaHint(daily.today.totalUsers, daily.yesterday.totalUsers)}
          />
          <Stat
            label="Visitors yesterday"
            value={count(daily.yesterday.totalUsers)}
            hint={`${count(daily.yesterday.screenPageViews)} views`}
          />
          <Stat label="Views today" value={count(daily.today.screenPageViews)} />
          <Stat label="Sessions today" value={count(daily.today.sessions)} />
        </div>
      ) : null}

      {daily && !daily.ok ? sectionFailure('Today vs. yesterday', daily.error) : null}

      <div className="stat-row">
        <Stat label="28d sessions" value={totals?.ok ? count(totals.sessions) : '—'} />
        <Stat label="28d users" value={totals?.ok ? count(totals.totalUsers) : '—'} />
        <Stat label="28d views" value={totals?.ok ? count(totals.screenPageViews) : '—'} />
        <Stat
          label="Engagement"
          value={totals?.ok ? percentFromRatio(totals.engagementRate) : '—'}
        />
        <Stat
          label="Avg. session"
          value={totals?.ok ? duration(totals.averageSessionDuration) : '—'}
        />
      </div>

      {totals && !totals.ok ? sectionFailure('Totals', totals.error) : null}

      {topPages?.ok ? (
        <DataTable
          columns={[
            { key: 'page', label: 'Top page (today)' },
            { key: 'views', label: 'Views', align: 'end' },
            { key: 'sessions', label: 'Sessions', align: 'end' },
          ]}
          rows={topPages.pages.slice(0, 5).map((page) => ({
            page: <code className="mono-clip">{page.pagePath ?? '—'}</code>,
            views: count(page.screenPageViews),
            sessions: count(page.sessions),
          }))}
          emptyLabel="No page data for this period."
        />
      ) : null}

      {topPages && !topPages.ok ? sectionFailure('Top pages', topPages.error) : null}

      {topReferrers?.ok ? (
        <DataTable
          columns={[
            { key: 'source', label: 'Top referrer (today)' },
            { key: 'sessions', label: 'Sessions', align: 'end' },
            { key: 'users', label: 'Users', align: 'end' },
          ]}
          rows={topReferrers.referrers.slice(0, 5).map((referrer) => ({
            source: <code className="mono-clip">{referrer.source ?? '—'}</code>,
            sessions: count(referrer.sessions),
            users: count(referrer.totalUsers),
          }))}
          emptyLabel="No referrer data for this period."
        />
      ) : null}

      {topReferrers && !topReferrers.ok ? sectionFailure('Top referrers', topReferrers.error) : null}
    </>
  );
}

/* ------------------------------ AdSense ------------------------------ */

export function AdSensePanel({ payload }: { payload: AdSensePayload }) {
  const summary = payload.sections?.summary;
  const daily = payload.sections?.daily;
  const currency = (daily?.ok ? daily.currency : null) ?? (summary?.ok ? summary.currency : null);
  const dailyRows = daily?.ok ? (daily.rows ?? daily.days ?? []) : [];

  return (
    <>
      {daily?.ok ? (
        <div className="stat-row">
          <Stat
            label="Revenue today"
            value={money(daily.today?.estimatedEarnings ?? 0, currency)}
            hint={deltaHint(
              daily.today?.estimatedEarnings ?? null,
              daily.yesterday?.estimatedEarnings ?? null,
            )}
          />
          <Stat
            label="Revenue yesterday"
            value={money(daily.yesterday?.estimatedEarnings ?? 0, currency)}
            hint={
              daily.yesterday?.rpm !== null && daily.yesterday?.rpm !== undefined
                ? `RPM ${money(daily.yesterday.rpm, currency)}`
                : undefined
            }
          />
          <Stat
            label="Page views today"
            value={count(daily.today?.pageViews ?? 0)}
            hint={`Yesterday: ${count(daily.yesterday?.pageViews ?? 0)}`}
          />
          <Stat
            label="Impressions today"
            value={count(daily.today?.impressions ?? 0)}
            hint={`Yesterday: ${count(daily.yesterday?.impressions ?? 0)}`}
          />
          <Stat
            label="Clicks today"
            value={count(daily.today?.clicks ?? 0)}
            hint={`Yesterday: ${count(daily.yesterday?.clicks ?? 0)}`}
          />
        </div>
      ) : null}

      <div className="stat-row">
        <Stat
          label="30d earnings"
          value={summary?.ok ? money(summary.estimatedEarnings, summary.currency) : '—'}
        />
        <Stat label="30d RPM" value={summary?.ok ? money(summary.rpm, summary.currency) : '—'} />
        <Stat label="30d page views" value={summary?.ok ? count(summary.pageViews) : '—'} />
        <Stat label="30d impressions" value={summary?.ok ? count(summary.impressions) : '—'} />
        <Stat label="30d clicks" value={summary?.ok ? count(summary.clicks) : '—'} />
      </div>

      {daily?.ok && dailyRows.length > 0 ? (
        <Sparkline
          values={dailyRows.map((day) => day.estimatedEarnings ?? 0)}
          label="Daily estimated earnings"
        />
      ) : null}

      {summary && !summary.ok ? sectionFailure('Summary', summary.error) : null}
      {daily && !daily.ok ? sectionFailure('Daily trend', daily.error) : null}
    </>
  );
}

/* --------------------------- Simple Analytics ------------------------- */

export function SimpleAnalyticsPanel({ payload }: { payload: SimpleAnalyticsPayload }) {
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
          label="Daily page views"
        />
      ) : null}

      {summary && !summary.ok ? sectionFailure('Summary', summary.error) : null}
      {daily && !daily.ok ? sectionFailure('Daily trend', daily.error) : null}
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
