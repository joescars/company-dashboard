/** Shape of the safe configuration returned by GET /api/config. */
export type SourceKey =
  | 'azure'
  | 'openrouter'
  | 'searchConsole'
  | 'ga4'
  | 'adsense'
  | 'simpleAnalytics'
  | 'cloudflare';

export interface PublicConfig {
  companyName: string;
  siteUrl: string | null;
  logoUrl: string | null;
  theme: { accent: string };
  sources: Record<SourceKey, { enabled: boolean }>;
}

export interface AuthUser {
  email: string;
  name: string;
}

export interface AuthStatus {
  configured: boolean;
  user: AuthUser | null;
  csrfToken: string;
}

export interface EnvVariable {
  name: string;
  description: string;
  howToGet: string;
  example?: string;
  docsUrl?: string;
  docsLabel?: string;
  set: boolean;
  live: boolean;
  required?: boolean;
}

export interface EnvGroup {
  id: string;
  label: string;
  description: string;
  variables: EnvVariable[];
}

export interface EnvManifest {
  groups: EnvGroup[];
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
    throw new Error(body.message ?? body.error ?? `request failed: ${response.status}`);
  }
  return (await response.json()) as T;
}

export async function fetchConfig(signal?: AbortSignal): Promise<PublicConfig> {
  const response = await fetch('/api/config', { signal, headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`config request failed: ${response.status}`);
  return (await response.json()) as PublicConfig;
}

export async function fetchAuthStatus(signal?: AbortSignal): Promise<AuthStatus> {
  return json<AuthStatus>(
    await fetch('/api/auth/status', { signal, headers: { Accept: 'application/json' } }),
  );
}

export async function signOut(csrfToken: string): Promise<void> {
  await json(
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'x-csrf-token': csrfToken, Accept: 'application/json' },
    }),
  );
}

export async function fetchEnvManifest(signal?: AbortSignal): Promise<EnvManifest> {
  return json<EnvManifest>(
    await fetch('/api/admin/env', { signal, headers: { Accept: 'application/json' } }),
  );
}

/* ------------------------------------------------------------------ *
 * Admin diagnostics & live source probes
 * ------------------------------------------------------------------ */

export interface DiagnosticsSourceStats {
  count: number;
  oldestAt: string | null;
  newestAt: string | null;
}

export interface PollerStatus {
  enabled: boolean;
  intervalMinutes: number;
  running: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastResults: { source: string; skipped?: boolean; ok?: boolean; error?: string }[];
}

export interface AdminDiagnostics {
  db: {
    sizeBytes: number;
    totalSnapshots: number;
    bySource: Record<string, DiagnosticsSourceStats>;
  };
  poller: PollerStatus;
}

export interface TestSourceResult {
  source: string;
  ok: boolean;
  latencyMs: number;
  sections: Record<string, { ok: boolean; error?: string }>;
  error: string | null;
}

export async function fetchAdminDiagnostics(signal?: AbortSignal): Promise<AdminDiagnostics> {
  return json<AdminDiagnostics>(
    await fetch('/api/admin/diagnostics', { signal, headers: { Accept: 'application/json' } }),
  );
}

export async function testAdminSource(
  csrfToken: string,
  source: SourceKey,
): Promise<TestSourceResult> {
  return json<TestSourceResult>(
    await fetch(`/api/admin/test-source/${source}`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrfToken, Accept: 'application/json' },
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Shared headline summary (/api/sources/summary)
 * ------------------------------------------------------------------ */

export interface SummaryPace {
  yesterdayValue: string;
  deltaText: string;
  direction: 'up' | 'down' | 'flat';
  markerRatio: number | null;
  prevFetchedAt?: string | null;
  tooltip?: string | null;
}

export interface SummaryMtd {
  label: string;
  value: string;
  tone?: 'good' | 'bad';
  tooltip?: string | null;
}

export interface SummaryItem {
  key: string;
  label: string;
  fullLabel: string;
  value: string;
  hint: string;
  progress: { ratio: number; pct: number; text: string } | null;
  pace: SummaryPace | null;
  mtd: SummaryMtd | null;
}

export interface SourcesSummary {
  companyName: string;
  siteUrl: string | null;
  accent: string;
  timeZone: string;
  updatedAt: string | null;
  baseline?: 'yesterday' | '7d';
  month: {
    label: string;
    shortLabel: string;
    dayOfMonth: number;
    daysInMonth: number;
    pct: number;
    net: {
      value: string;
      breakdown: string;
      negative: boolean;
      tooltip?: string | null;
    } | null;
    projected?: {
      adRevenue: number | null;
      openrouter: number | null;
      net: number | null;
    } | null;
  };
  items: SummaryItem[];
}

export async function fetchSourcesSummary(
  baseline: 'yesterday' | '7d' = 'yesterday',
  signal?: AbortSignal,
): Promise<SourcesSummary> {
  const qs = baseline === '7d' ? '?baseline=7d' : '';
  return json<SourcesSummary>(
    await fetch(`/api/sources/summary${qs}`, { signal, headers: { Accept: 'application/json' } }),
  );
}

/* ------------------------------------------------------------------ *
 * Chart event annotations (/api/annotations)
 * ------------------------------------------------------------------ */

export type AnnotationCategory = 'general' | 'ads' | 'seo' | 'security' | 'infra';

export interface Annotation {
  id: number;
  date: string;
  label: string;
  category: AnnotationCategory;
  notes: string | null;
  createdAt: string;
}

export interface CreateAnnotationInput {
  date: string;
  label: string;
  category?: AnnotationCategory;
  notes?: string;
}

export async function fetchAnnotations(signal?: AbortSignal): Promise<Annotation[]> {
  const data = await json<{ annotations: Annotation[] }>(
    await fetch('/api/annotations', { signal, headers: { Accept: 'application/json' } }),
  );
  return data.annotations;
}

export async function createAnnotation(
  csrfToken: string,
  input: CreateAnnotationInput,
): Promise<Annotation> {
  return json<Annotation>(
    await fetch('/api/annotations', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        Accept: 'application/json',
      },
      body: JSON.stringify(input),
    }),
  );
}

export async function deleteAnnotation(csrfToken: string, id: number): Promise<void> {
  await json<{ ok: boolean }>(
    await fetch(`/api/annotations/${id}`, {
      method: 'DELETE',
      headers: { 'x-csrf-token': csrfToken, Accept: 'application/json' },
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Source data
 *
 * Every fetchable source returns the same outer envelope. Sections are
 * optional and independently fallible, so a partial outage renders a partial
 * tile instead of an empty one.
 * ------------------------------------------------------------------ */

/** A section that either carries data or carries the reason it doesn't. */
export type Section<T> = ({ ok: true } & T) | { ok: false; error: string };

export interface SourceHealth {
  ok: boolean;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface SourceEnvelope<T> {
  source: SourceKey;
  enabled: boolean;
  health: SourceHealth;
  snapshot: { id: number; fetchedAt: string; payload: T } | null;
  data: T | null;
  fetchedAt: string | null;
  sameTimeYesterday?: { id: number; fetchedAt: string; payload: T } | null;
  sameTimeLastWeek?: { id: number; fetchedAt: string; payload: T } | null;
}

export interface RefreshResult<T> {
  source: SourceKey;
  ok: boolean;
  saved: boolean;
  fetchedAt: string | null;
  snapshotId: number | null;
  health: SourceHealth;
  data: T | null;
  sameTimeYesterday?: { id: number; fetchedAt: string; payload: T } | null;
  sameTimeLastWeek?: { id: number; fetchedAt: string; payload: T } | null;
  error?: string;
  message?: string;
}

export interface HistoryPoint {
  date: string;
  visitors: number | null;
  pageviews: number | null;
  clicks: number | null;
  adRevenue: number | null;
  aiSpend: number | null;
  wafEvents: number | null;
}

export interface HistoryResponse {
  days: number;
  startDate: string;
  endDate: string;
  series: HistoryPoint[];
}

/* Per-source payloads, mirroring server/src/sources/*.js. */

export interface AzurePayload {
  ok: boolean;
  fetchedAt: string;
  billingLagHours?: number;
  dataThrough?: string | null;
  sections: {
    cost?: Section<{
      currency: string | null;
      total: number;
      previousTotal?: number | null;
      byService?: { name: string | null; cost: number }[];
    }>;
    metrics?: Section<{
      resources: {
        resourceId: string;
        ok: boolean;
        error?: string;
        metrics: { name: string; unit: string | null; average: number | null; maximum: number | null }[];
      }[];
    }>;
  };
  errors: Record<string, string> | null;
}

export interface OpenRouterPayload {
  ok: boolean;
  fetchedAt: string;
  hasManagementKey?: boolean;
  sections: {
    key?: Section<{
      label: string | null;
      limit: number | null;
      usage: number | null;
      usageDaily?: number | null;
      usageWeekly?: number | null;
      usageMonthly?: number | null;
      remaining: number | null;
    }>;
    credits?: Section<{ totalCredits: number | null; totalUsage: number | null; remaining: number | null }>;
    activity?: Section<{
      windowDays?: number;
      usage?: number;
      requests?: number;
      daily?: { date: string; requests: number; usage: number }[];
      models?: { model: string; requests: number; usage: number }[];
      points?: { date: string; requests: number; usage: number }[];
      totals?: { requests: number; usage: number };
    }>;
  };
  errors: Record<string, string> | null;
}

export interface SearchConsoleDailyRow {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface SearchConsolePayload {
  ok: boolean;
  period?: { startDate: string; endDate: string };
  /** `ctr` is a ratio (0.0336), exactly as the Search Console API returns it. */
  totals?: { clicks: number; impressions: number; ctr: number; position: number };
  mtd?: {
    startDate: string;
    endDate: string;
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  };
  daily?: {
    todayDate: string;
    yesterdayDate: string;
    today: SearchConsoleDailyRow | null;
    yesterday: SearchConsoleDailyRow | null;
    latest: SearchConsoleDailyRow | null;
    previous: SearchConsoleDailyRow | null;
    rows: SearchConsoleDailyRow[];
  };
  queries?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
  todayQueries?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
  yesterdayQueries?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
  pages?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[];
  error?: string;
}

export interface Ga4DailyBucket {
  totalUsers: number | null;
  sessions: number | null;
  screenPageViews: number | null;
  engagementRate?: number | null;
  averageSessionDuration?: number | null;
}

export interface Ga4Payload {
  ok: boolean;
  fetchedAt: string;
  period: { startDate: string; endDate: string };
  sections: {
    totals?: Section<{
      sessions: number | null;
      totalUsers: number | null;
      screenPageViews: number | null;
      engagementRate: number | null;
      averageSessionDuration: number | null;
    }>;
    topPages?: Section<{
      pages: { pagePath: string | null; screenPageViews: number | null; sessions: number | null }[];
      yesterdayPages?: { pagePath: string | null; screenPageViews: number | null; sessions: number | null }[];
      pages28d?: { pagePath: string | null; screenPageViews: number | null; sessions: number | null }[];
    }>;
    topReferrers?: Section<{
      referrers: { source: string | null; sessions: number | null; totalUsers: number | null }[];
      yesterdayReferrers?: { source: string | null; sessions: number | null; totalUsers: number | null }[];
      referrers28d?: { source: string | null; sessions: number | null; totalUsers: number | null }[];
    }>;
    daily?: Section<{
      today: Ga4DailyBucket;
      yesterday: Ga4DailyBucket;
      mtd?: Ga4DailyBucket | null;
      mtdPeriod?: { startDate: string; endDate: string };
    }>;
  };
  errors: Record<string, string> | null;
}

export interface AdSenseDailyRow {
  date: string;
  estimatedEarnings: number | null;
  pageViews: number | null;
  impressions: number | null;
  clicks: number | null;
  rpm?: number | null;
  pageViewsCtr?: number | null;
  impressionsCtr?: number | null;
  viewability?: number | null;
  coverage?: number | null;
}

export interface AdSenseSummary {
  currency: string | null;
  estimatedEarnings: number | null;
  pageViews: number | null;
  impressions: number | null;
  clicks: number | null;
  rpm: number | null;
  pageViewsCtr?: number | null;
  impressionsCtr?: number | null;
  viewability?: number | null;
  coverage?: number | null;
}

export interface AdSenseFormatRow {
  platform: string | null;
  format: string | null;
  estimatedEarnings: number | null;
  shareRatio: number | null;
  impressions: number | null;
  clicks: number | null;
  impressionsCtr: number | null;
  impressionsRpm: number | null;
  viewability: number | null;
}

export interface AdSenseHealthAlert {
  code: string;
  severity: 'warn';
  label: string;
  detail: string;
}

export interface AdSensePayload {
  ok: boolean;
  fetchedAt: string;
  period: { startDate: string; endDate: string };
  sections: {
    summary?: Section<AdSenseSummary>;
    mtd?: Section<
      AdSenseSummary & {
        startDate: string;
        endDate: string;
      }
    >;
    daily?: Section<{
      currency: string | null;
      todayDate?: string;
      yesterdayDate?: string;
      today?: AdSenseDailyRow | null;
      yesterday?: AdSenseDailyRow | null;
      rows?: AdSenseDailyRow[];
      days?: AdSenseDailyRow[];
    }>;
    formats?: Section<{
      windowDays: number;
      currency: string | null;
      totalEarnings: number | null;
      rows: AdSenseFormatRow[];
    }>;
    health?: Section<{
      alerts: AdSenseHealthAlert[];
      baseline?: {
        pageViewsCtr: number | null;
        impressionsCtr: number | null;
        viewability: number | null;
        coverage: number | null;
      };
    }>;
  };
  errors: Record<string, string> | null;
}

export interface SimpleAnalyticsPayload {
  ok: boolean;
  fetchedAt: string;
  period: { startDate: string; endDate: string };
  sections: {
    summary?: Section<{
      visitors: number | null;
      pageviews: number | null;
      secondsOnPage: number | null;
    }>;
    daily?: Section<{ days: { date: string; pageviews: number; visitors: number }[] }>;
  };
  errors: Record<string, string> | null;
}

export interface CloudflareTrafficBucket {
  requests: number;
  cachedRequests: number;
  cacheHitRatio: number;
  bytes: number;
  cachedBytes: number;
  uniques: number;
  pageViews: number;
  threats: number;
  errors4xx: number;
  errors5xx: number;
}

export interface CloudflarePayload {
  ok: boolean;
  fetchedAt: string;
  sections: {
    traffic?: Section<{
      totals: CloudflareTrafficBucket;
      today: CloudflareTrafficBucket | null;
      yesterday: CloudflareTrafficBucket | null;
      daily: {
        date: string;
        requests: number;
        cachedRequests: number;
        bytes: number;
        threats: number;
        uniques: number;
      }[];
    }>;
    waf?: Section<{
      windowHours: number;
      totalEvents: number;
      byAction: { action: string; count: number }[];
      bySource: { source: string; count: number }[];
      byRule?: {
        ruleId: string;
        description: string;
        action: string;
        source: string;
        count: number;
      }[];
      topAsns?: {
        asn: string;
        country: string;
        action: string;
        count: number;
      }[];
    }>;
    webAnalytics?: Section<{
      windowDays: number;
      hosts: string[];
      todayDate?: string | null;
      yesterdayDate?: string | null;
      mtdPeriod?: { startDate: string; endDate: string } | null;
      totals: { visits: number; pageViews: number };
      today: { visits: number; pageViews: number } | null;
      yesterday: { visits: number; pageViews: number } | null;
      mtd?: { visits: number; pageViews: number } | null;
      googleSearch?: {
        today: { visits: number; pageViews: number } | null;
        yesterday: { visits: number; pageViews: number } | null;
        mtd: { visits: number; pageViews: number } | null;
      } | null;
      daily: { date: string; visits: number; pageViews: number }[];
      referrers: { host: string; visits: number; pageViews: number }[];
      todayReferrers?: { host: string; visits: number; pageViews: number }[];
      yesterdayReferrers?: { host: string; visits: number; pageViews: number }[];
    }>;
    workers?: Section<{
      windowDays: number;
      totals: {
        requests: number;
        errors: number;
        errorRate: number;
        subrequests: number;
      };
      scripts: {
        scriptName: string;
        requests: number;
        errors: number;
        errorRate: number;
        subrequests: number;
        cpuTimeP99Ms: number | null;
      }[];
      daily: { date: string; requests: number; errors: number }[];
    }>;
    pages?: Section<{
      totalProjects: number;
      projects: {
        name: string;
        subdomain: string | null;
        productionBranch: string | null;
        latestDeployment: {
          id: string;
          environment: string | null;
          status: string | null;
          branch: string | null;
          commitHash: string | null;
          createdAt: string | null;
        } | null;
      }[];
    }>;
  };
  errors: Record<string, string> | null;
}

export interface SourcePayloadMap {
  azure: AzurePayload;
  openrouter: OpenRouterPayload;
  searchConsole: SearchConsolePayload;
  ga4: Ga4Payload;
  adsense: AdSensePayload;
  simpleAnalytics: SimpleAnalyticsPayload;
  cloudflare: CloudflarePayload;
}

export async function fetchHistory(days = 90, signal?: AbortSignal): Promise<HistoryResponse> {
  return json<HistoryResponse>(
    await fetch(`/api/sources/history?days=${encodeURIComponent(String(days))}`, {
      signal,
      headers: { Accept: 'application/json' },
    }),
  );
}

export async function fetchSource<K extends SourceKey>(
  source: K,
  signal?: AbortSignal,
): Promise<SourceEnvelope<SourcePayloadMap[K]>> {
  return json<SourceEnvelope<SourcePayloadMap[K]>>(
    await fetch(`/api/sources/${source}`, { signal, headers: { Accept: 'application/json' } }),
  );
}

export async function refreshSource<K extends SourceKey>(
  source: K,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<RefreshResult<SourcePayloadMap[K]>> {
  const response = await fetch(`/api/sources/${source}/refresh`, {
    method: 'POST',
    signal,
    headers: { 'x-csrf-token': csrfToken, Accept: 'application/json' },
  });
  const body = (await response.json().catch(() => ({}))) as Partial<
    RefreshResult<SourcePayloadMap[K]>
  >;
  // A 502 from our own route carries a usable JSON envelope (health + error).
  // However, a reverse proxy (e.g. Cloudflare / nginx) may intercept 502 and
  // replace the body with an HTML error page, leaving `body.health` missing.
  // In that case, read back the latest server state via GET (HTTP 200) so the
  // UI still surfaces the real upstream error message saved by the server.
  if (response.status === 502 && !body.health) {
    try {
      const latest = await fetchSource(source, signal);
      return {
        source,
        ok: false,
        saved: false,
        fetchedAt: latest.fetchedAt,
        snapshotId: latest.snapshot?.id ?? null,
        health: latest.health,
        data: latest.data,
        sameTimeYesterday: latest.sameTimeYesterday ?? null,
        sameTimeLastWeek: latest.sameTimeLastWeek ?? null,
        error: 'source_fetch_failed',
        message: latest.health.lastError ?? 'refresh failed: HTTP 502',
      };
    } catch {
      throw new Error('refresh failed: HTTP 502');
    }
  }
  if ((!response.ok && response.status !== 502) || !body.health) {
    throw new Error(body.message ?? body.error ?? `refresh failed: HTTP ${response.status}`);
  }
  return body as RefreshResult<SourcePayloadMap[K]>;
}


export async function saveEnvValues(
  csrfToken: string,
  values: Record<string, string>,
): Promise<{ applied: string[]; restartRequired: string[] }> {
  return json(
    await fetch('/api/admin/env', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        Accept: 'application/json',
      },
      body: JSON.stringify(values),
    }),
  );
}

export async function sendTestAlert(
  csrfToken: string,
): Promise<{ ok: boolean; error?: string }> {
  return json<{ ok: boolean; error?: string }>(
    await fetch('/api/admin/alerts/test', {
      method: 'POST',
      headers: {
        'x-csrf-token': csrfToken,
        Accept: 'application/json',
      },
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Search Console keyword explorer
 * ------------------------------------------------------------------ */

export type SearchConsoleSearchType = 'web' | 'image' | 'video' | 'news';
export type SearchConsoleDevice = '' | 'DESKTOP' | 'MOBILE' | 'TABLET';

export interface KeywordMetricsTotals {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface KeywordRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  prevClicks: number | null;
  prevImpressions: number | null;
  prevCtr: number | null;
  prevPosition: number | null;
  clicksDelta: number | null;
  impressionsDelta: number | null;
  ctrDelta: number | null;
  positionDelta: number | null;
  isNew: boolean;
}

export interface KeywordsResponse {
  siteUrl: string;
  fetchedAt: string;
  period: { startDate: string; endDate: string };
  previousPeriod: { startDate: string; endDate: string } | null;
  filters: {
    searchType: SearchConsoleSearchType;
    device: string | null;
    country: string | null;
    queryFilter: string;
    pageFilter: string;
    rowLimit: number;
    compare: boolean;
  };
  totals: KeywordMetricsTotals;
  previousTotals: KeywordMetricsTotals | null;
  daily: SearchConsoleDailyRow[];
  previousDaily: SearchConsoleDailyRow[] | null;
  keywords: KeywordRow[];
  truncated: boolean;
}

export interface KeywordDetailResponse {
  query: string;
  period: { startDate: string; endDate: string };
  totals: KeywordMetricsTotals;
  daily: SearchConsoleDailyRow[];
  pages: { page: string; clicks: number; impressions: number; ctr: number; position: number }[];
  devices: { device: string; clicks: number; impressions: number; ctr: number; position: number }[];
  countries: { country: string; clicks: number; impressions: number; ctr: number; position: number }[];
}

export interface KeywordsQueryParams {
  preset?: 'yesterday';
  days?: number;
  startDate?: string;
  endDate?: string;
  compare?: boolean;
  searchType?: SearchConsoleSearchType;
  device?: SearchConsoleDevice;
  country?: string;
  query?: string;
  page?: string;
  limit?: number;
}

export async function fetchKeywords(
  params: KeywordsQueryParams,
  signal?: AbortSignal,
): Promise<KeywordsResponse> {
  const qs = new URLSearchParams();
  if (params.preset) {
    qs.set('preset', params.preset);
  } else if (params.startDate && params.endDate) {
    qs.set('startDate', params.startDate);
    qs.set('endDate', params.endDate);
  } else if (params.days) {
    qs.set('days', String(params.days));
  }
  if (params.compare !== undefined) qs.set('compare', params.compare ? 'true' : 'false');
  if (params.searchType) qs.set('searchType', params.searchType);
  if (params.device) qs.set('device', params.device);
  if (params.country) qs.set('country', params.country);
  if (params.query) qs.set('query', params.query);
  if (params.page) qs.set('page', params.page);
  if (params.limit) qs.set('limit', String(params.limit));

  return json<KeywordsResponse>(
    await fetch(`/api/sources/searchConsole/keywords?${qs.toString()}`, {
      signal,
      headers: { Accept: 'application/json' },
    }),
  );
}

export async function fetchKeywordDetail(
  q: string,
  params: Pick<
    KeywordsQueryParams,
    'preset' | 'days' | 'startDate' | 'endDate' | 'searchType' | 'device' | 'country' | 'page'
  >,
  signal?: AbortSignal,
): Promise<KeywordDetailResponse> {
  const qs = new URLSearchParams({ q });
  if (params.preset) {
    qs.set('preset', params.preset);
  } else if (params.startDate && params.endDate) {
    qs.set('startDate', params.startDate);
    qs.set('endDate', params.endDate);
  } else if (params.days) {
    qs.set('days', String(params.days));
  }
  if (params.searchType) qs.set('searchType', params.searchType);
  if (params.device) qs.set('device', params.device);
  if (params.country) qs.set('country', params.country);
  if (params.page) qs.set('page', params.page);

  return json<KeywordDetailResponse>(
    await fetch(`/api/sources/searchConsole/keywords/detail?${qs.toString()}`, {
      signal,
      headers: { Accept: 'application/json' },
    }),
  );
}
