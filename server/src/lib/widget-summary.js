/**
 * Builds the compact headline summary consumed by mobile widgets (e.g. iOS
 * Scriptable) from locally cached source snapshots.
 *
 * Mirrors the top unified strip in web/src/pages/Dashboard.tsx so the iPhone
 * widget shows the exact same Visitors, Page views, Search clicks, Ad revenue,
 * AI spend, same-time-yesterday pace, and Net MTD figures as the web UI —
 * without ever triggering upstream API calls.
 */

import { latestSnapshot, snapshotNear } from './db.js';
import { localIsoDate } from './time.js';

const DASH = '—';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Sources whose snapshots feed the top headline summary. */
export const SUMMARY_SOURCES = [
  'cloudflare',
  'ga4',
  'simpleAnalytics',
  'searchConsole',
  'adsense',
  'azure',
  'openrouter',
];

/** Load cached snapshots + baseline comparisons for summary endpoints. */
export function loadSummarySnapshots(config) {
  const snapshotsBySource = {};
  for (const key of SUMMARY_SOURCES) {
    if (!config?.sources?.[key]?.enabled) continue;
    const snapshot = latestSnapshot(null, key);
    const fetchedAt = snapshot?.fetchedAt ?? null;
    snapshotsBySource[key] = {
      data: snapshot?.payload ?? null,
      fetchedAt,
      sameTimeYesterday: snapshotNearOffsetForSummary(key, fetchedAt, DAY_MS),
      sameTimeLastWeek: snapshotNearOffsetForSummary(key, fetchedAt, 7 * DAY_MS),
    };
  }
  return snapshotsBySource;
}

function snapshotNearOffsetForSummary(source, fetchedAt, offsetMs) {
  if (!fetchedAt) return null;
  const ms = Date.parse(fetchedAt);
  if (!Number.isFinite(ms)) return null;
  const prev = snapshotNear(null, source, new Date(ms - offsetMs).toISOString());
  return prev ? { id: prev.id, fetchedAt: prev.fetchedAt, payload: prev.payload } : null;
}

export function buildWidgetSummary(
  config,
  snapshotsBySource,
  { now = new Date(), baseline = 'yesterday' } = {},
) {
  const timeZone = config?.timeZone ?? 'UTC';
  const resolvedBaseline = baseline === '7d' ? '7d' : 'yesterday';
  const monthMtd = buildMonthMtd(snapshotsBySource, { now, timeZone });
  const items = buildSummaryItems(snapshotsBySource, monthMtd, {
    baseline: resolvedBaseline,
    timeZone,
  });

  const timestamps = Object.values(snapshotsBySource)
    .map((entry) => entry?.fetchedAt)
    .filter((value) => typeof value === 'string' && value.length > 0)
    .sort();
  const updatedAt = timestamps.at(-1) ?? null;

  return {
    companyName: config?.companyName ?? 'Company Dashboard',
    siteUrl: config?.siteUrl ?? null,
    accent: config?.theme?.accent ?? '#0b57d0',
    timeZone,
    updatedAt,
    baseline: resolvedBaseline,
    month: {
      label: monthMtd.monthFullLabel,
      shortLabel: monthMtd.mtdLabel,
      dayOfMonth: monthMtd.dayOfMonth,
      daysInMonth: monthMtd.daysInMonth,
      pct: monthMtd.monthPct,
      net: monthMtd.net ?? null,
      projected: monthMtd.projected ?? null,
    },
    items,
  };
}

/* --------------------------- monthly rollup --------------------------- */

function buildMonthMtd(snapshots, { now, timeZone }) {
  const todayIso = localIsoDate(now, timeZone);
  const [yearStr, monthStr, dayStr] = todayIso.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const dayOfMonth = Number(dayStr);
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const monthPct = Math.max(1, Math.min(100, Math.round((dayOfMonth / daysInMonth) * 100)));
  const monthStart = `${yearStr}-${monthStr}-01`;

  const anchorDate = new Date(Date.UTC(year, monthIndex, dayOfMonth));
  const monthShort = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    timeZone: 'UTC',
  }).format(anchorDate);
  const monthFullLabel = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(anchorDate);
  const mtdLabel = `${monthShort} MTD (${dayOfMonth}d)`;

  let visitors;
  let pageviews;
  let clicks;
  let adRevenueMtd;
  let aiSpendMtd;

  const cf = snapshots.cloudflare?.data;
  const cfRum = cf?.sections?.webAnalytics?.ok ? cf.sections.webAnalytics : null;
  const ga4 = snapshots.ga4?.data;
  const ga4Daily = ga4?.sections?.daily?.ok ? ga4.sections.daily : null;
  const ga4Mtd = ga4Daily?.mtd ?? null;
  const sa = snapshots.simpleAnalytics?.data;
  const saDays = sa?.sections?.daily?.ok ? sa.sections.daily.days : null;

  const cfMtd =
    cfRum?.mtd ??
    (Array.isArray(cfRum?.daily)
      ? (() => {
          const mtdDays = cfRum.daily.filter(
            (day) => typeof day.date === 'string' && day.date >= monthStart,
          );
          if (mtdDays.length === 0) return null;
          return {
            visits: mtdDays.reduce((sum, day) => sum + (num(day.visits) ?? 0), 0),
            pageViews: mtdDays.reduce((sum, day) => sum + (num(day.pageViews) ?? 0), 0),
          };
        })()
      : null);

  if (cfMtd) {
    const span = cfRum?.mtdPeriod ? periodSpan(cfRum.mtdPeriod) : mtdLabel;
    if (num(cfMtd.visits) !== null) {
      visitors = {
        label: mtdLabel,
        value: count(cfMtd.visits),
        tooltip: `Cloudflare Web Analytics · ${span}`,
      };
    }
    if (num(cfMtd.pageViews) !== null) {
      pageviews = {
        label: mtdLabel,
        value: count(cfMtd.pageViews),
        tooltip: `Cloudflare Web Analytics · ${span}`,
      };
    }
  } else if (ga4Mtd) {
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
  } else if (Array.isArray(saDays) && saDays.length > 0) {
    const mtdDays = saDays.filter((day) => typeof day.date === 'string' && day.date >= monthStart);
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

  const cfGoogleMtd = cfRum?.googleSearch?.mtd ?? null;
  const gsc = snapshots.searchConsole?.data;
  if (cfGoogleMtd && num(cfGoogleMtd.visits) !== null) {
    const span = cfRum?.mtdPeriod ? periodSpan(cfRum.mtdPeriod) : mtdLabel;
    clicks = {
      label: mtdLabel,
      value: count(cfGoogleMtd.visits),
      tooltip: `Cloudflare Web Analytics · Google Search referrals (${span})`,
    };
  } else if (gsc?.mtd && num(gsc.mtd.clicks) !== null) {
    const span = periodSpan({ startDate: gsc.mtd.startDate, endDate: gsc.mtd.endDate });
    clicks = {
      label: mtdLabel,
      value: count(gsc.mtd.clicks),
      tooltip: `Search Console (${span}) · CTR ${percentFromRatio(gsc.mtd.ctr)} · avg pos ${position(gsc.mtd.position)}`,
    };
  }

  const ads = snapshots.adsense?.data;
  const adsMtd = ads?.sections?.mtd?.ok ? ads.sections.mtd : null;
  const adsDaily = ads?.sections?.daily?.ok ? ads.sections.daily : null;
  const adsSummary = ads?.sections?.summary?.ok ? ads.sections.summary : null;
  let adRevenueNum = null;
  let adCurrency = null;
  let adTooltip = null;

  if (adsMtd && num(adsMtd.estimatedEarnings) !== null) {
    adRevenueNum = num(adsMtd.estimatedEarnings);
    adCurrency = adsMtd.currency ?? adsSummary?.currency ?? null;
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
      ...(adTooltip ? { tooltip: adTooltip } : {}),
    };
  }

  const azure = snapshots.azure?.data;
  const azureCost = azure?.sections?.cost?.ok ? azure.sections.cost : null;
  const or = snapshots.openrouter?.data;
  const orKey = or?.sections?.key?.ok ? or.sections.key : null;
  const orActivity = or?.sections?.activity?.ok ? or.sections.activity : null;

  const azureTotal = azureCost ? num(azureCost.total) : null;
  const orDailyRows = orActivity?.daily ?? orActivity?.points ?? null;
  const orMtdFromActivity =
    Array.isArray(orDailyRows) && orDailyRows.length > 0
      ? orDailyRows
          .filter((row) => typeof row.date === 'string' && row.date >= monthStart)
          .reduce((sum, row) => sum + (num(row.usage) ?? 0), 0)
      : null;
  const orTotal = orMtdFromActivity ?? num(orKey?.usageMonthly);
  const aiSpendNum =
    azureTotal !== null || orTotal !== null ? (azureTotal ?? 0) + (orTotal ?? 0) : null;
  const spendCurrency = azureCost?.currency ?? adCurrency ?? 'USD';

  let net;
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

  let projected = null;
  if (dayOfMonth >= 3 && (adRevenueNum !== null || orTotal !== null)) {
    const multiplier = daysInMonth / dayOfMonth;
    const round2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;
    projected = {
      adRevenue: adRevenueNum !== null ? round2(adRevenueNum * multiplier) : null,
      openrouter: orTotal !== null ? round2(orTotal * multiplier) : null,
      net:
        adRevenueNum !== null
          ? round2((adRevenueNum - (orTotal ?? 0)) * multiplier)
          : null,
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

function buildSummaryItems(snapshots, monthMtd, { baseline = 'yesterday', timeZone } = {}) {
  const items = [];
  const prevFor = (key) =>
    baseline === '7d' ? snapshots[key]?.sameTimeLastWeek : snapshots[key]?.sameTimeYesterday;

  const cf = snapshots.cloudflare?.data;
  const cfRum = cf?.sections?.webAnalytics?.ok ? cf.sections.webAnalytics : null;
  const cfPrev = prevFor('cloudflare');
  const cfPrevRum = cfPrev?.payload?.sections?.webAnalytics?.ok
    ? cfPrev.payload.sections.webAnalytics
    : null;
  const canCompareCf = Boolean(
    cfPrevRum && (!cfRum?.todayDate || cfPrevRum.todayDate !== cfRum.todayDate),
  );

  const ga4 = snapshots.ga4?.data;
  const ga4Prev = prevFor('ga4');
  const ga4PrevPayload = ga4Prev?.payload;
  const sa = snapshots.simpleAnalytics?.data;

  if (cfRum && (cfRum.today || cfRum.yesterday)) {
    const todayVisits = cfRum.today?.visits ?? 0;
    const yesterdayVisits = cfRum.yesterday?.visits ?? null;
    const prevTodayVisits = canCompareCf ? cfPrevRum.today?.visits : null;
    const visitorsPace = paceOf(
      todayVisits,
      prevTodayVisits,
      yesterdayVisits,
      count,
      cfPrev?.fetchedAt,
      timeZone,
    );
    items.push({
      key: 'visitors',
      label: 'Visitors',
      fullLabel: 'Visitors today',
      value: count(todayVisits),
      hint:
        yesterdayVisits !== null
          ? visitorsPace
            ? `${count(yesterdayVisits)} full yesterday`
            : `Yesterday: ${count(yesterdayVisits)}`
          : 'Cloudflare Web Analytics',
      progress: progressOf(todayVisits, yesterdayVisits),
      pace: visitorsPace,
      mtd: monthMtd.visitors ?? null,
    });

    const todayPageViews = cfRum.today?.pageViews ?? 0;
    const yesterdayPageViews = cfRum.yesterday?.pageViews ?? null;
    const prevTodayPageViews = canCompareCf ? cfPrevRum.today?.pageViews : null;
    const pageViewsPace = paceOf(
      todayPageViews,
      prevTodayPageViews,
      yesterdayPageViews,
      count,
      cfPrev?.fetchedAt,
      timeZone,
    );
    items.push({
      key: 'pageviews',
      label: 'Page views',
      fullLabel: 'Page views today',
      value: count(todayPageViews),
      hint:
        yesterdayPageViews !== null
          ? pageViewsPace
            ? `${count(yesterdayPageViews)} full yesterday`
            : `Yesterday: ${count(yesterdayPageViews)}`
          : 'Cloudflare Web Analytics',
      progress: progressOf(todayPageViews, yesterdayPageViews),
      pace: pageViewsPace,
      mtd: monthMtd.pageviews ?? null,
    });
  } else if (ga4?.sections?.daily?.ok) {
    const prevDaily = ga4PrevPayload?.sections?.daily?.ok ? ga4PrevPayload.sections.daily : null;
    items.push({
      key: 'visitors',
      label: 'Visitors',
      fullLabel: 'Visitors today',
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
        prevDaily?.today?.totalUsers,
        ga4.sections.daily.yesterday.totalUsers,
        count,
        ga4Prev?.fetchedAt,
        timeZone,
      ),
      mtd: monthMtd.visitors ?? null,
    });
    items.push({
      key: 'pageviews',
      label: 'Page views',
      fullLabel: 'Page views today',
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
        prevDaily?.today?.screenPageViews,
        ga4.sections.daily.yesterday.screenPageViews,
        count,
        ga4Prev?.fetchedAt,
        timeZone,
      ),
      mtd: monthMtd.pageviews ?? null,
    });
  } else if (ga4?.sections?.totals?.ok) {
    items.push({
      key: 'visitors',
      label: 'Sessions',
      fullLabel: 'Sessions',
      value: count(ga4.sections.totals.sessions),
      hint: ga4.period ? periodSpan(ga4.period) : 'Google Analytics 4',
      progress: null,
      pace: null,
      mtd: null,
    });
  } else if (sa?.sections?.summary?.ok) {
    items.push({
      key: 'visitors',
      label: 'Visitors',
      fullLabel: 'Visitors',
      value: count(sa.sections.summary.visitors),
      hint: sa.period ? periodSpan(sa.period) : 'Simple Analytics',
      progress: null,
      pace: null,
      mtd: monthMtd.visitors ?? null,
    });
  }

  const cfGoogle = cfRum?.googleSearch ?? null;
  const gsc = snapshots.searchConsole?.data;
  const gscPrev = prevFor('searchConsole');
  const gscPrevPayload = gscPrev?.payload;
  if (cfGoogle && (cfGoogle.today || cfGoogle.yesterday)) {
    const todayGoogle = cfGoogle.today?.visits ?? 0;
    const yesterdayGoogle = cfGoogle.yesterday?.visits ?? null;
    const prevTodayGoogle = canCompareCf ? cfPrevRum.googleSearch?.today?.visits : null;
    const pace = paceOf(
      todayGoogle,
      prevTodayGoogle,
      yesterdayGoogle,
      count,
      cfPrev?.fetchedAt,
      timeZone,
    );
    items.push({
      key: 'clicks',
      label: 'Google',
      fullLabel: 'Google referrals today',
      value: count(todayGoogle),
      hint:
        yesterdayGoogle !== null
          ? pace
            ? `${count(yesterdayGoogle)} full yesterday`
            : `Yesterday: ${count(yesterdayGoogle)}`
          : 'Cloudflare Web Analytics',
      progress: progressOf(todayGoogle, yesterdayGoogle),
      pace,
      mtd: monthMtd.clicks ?? null,
    });
  } else if (gsc?.daily?.today || gsc?.daily?.yesterday) {
    const todayClicks = gsc.daily.today ? count(gsc.daily.today.clicks) : 'Pending';
    const yesterdayClicks = gsc.daily.yesterday ? count(gsc.daily.yesterday.clicks) : 'Pending';
    const prevTodayClicks =
      gscPrevPayload?.daily?.today && gscPrevPayload.daily.todayDate !== gsc.daily.todayDate
        ? gscPrevPayload.daily.today.clicks
        : null;
    const pace = paceOf(
      gsc.daily.today?.clicks,
      prevTodayClicks,
      gsc.daily.yesterday?.clicks,
      count,
      gscPrev?.fetchedAt,
      timeZone,
    );
    items.push({
      key: 'clicks',
      label: 'Clicks',
      fullLabel: 'Search clicks today',
      value: todayClicks,
      hint: pace ? `${yesterdayClicks} full yesterday` : `Yesterday: ${yesterdayClicks}`,
      progress: progressOf(gsc.daily.today?.clicks, gsc.daily.yesterday?.clicks),
      pace,
      mtd: monthMtd.clicks ?? null,
    });
  } else if (gsc?.daily?.latest) {
    items.push({
      key: 'clicks',
      label: 'Clicks',
      fullLabel: `Search clicks (${shortDate(gsc.daily.latest.date)})`,
      value: count(gsc.daily.latest.clicks),
      hint: gsc.daily.previous
        ? `Prior day: ${count(gsc.daily.previous.clicks)}`
        : 'Latest available (GSC lag)',
      progress: progressOf(gsc.daily.latest.clicks, gsc.daily.previous?.clicks),
      pace: null,
      mtd: monthMtd.clicks ?? null,
    });
  } else if (gsc?.totals) {
    items.push({
      key: 'clicks',
      label: 'Clicks',
      fullLabel: 'Search clicks',
      value: count(gsc.totals.clicks),
      hint: `CTR ${percentFromRatio(gsc.totals.ctr)} · pos ${position(gsc.totals.position)}`,
      progress: null,
      pace: null,
      mtd: monthMtd.clicks ?? null,
    });
  }

  const ads = snapshots.adsense?.data;
  const adsPrev = prevFor('adsense');
  const adsPrevPayload = adsPrev?.payload;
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
    const fmtMoney = (value) => money(value, currency);
    const fullYesterdayFormatted = adsDaily.yesterday
      ? money(adsDaily.yesterday.estimatedEarnings, currency)
      : money(0, currency);
    const pace = paceOf(
      adsDaily.today?.estimatedEarnings ?? 0,
      prevSameDayEarnings,
      adsDaily.yesterday?.estimatedEarnings,
      fmtMoney,
      adsPrev?.fetchedAt,
      timeZone,
    );
    items.push({
      key: 'adRevenue',
      label: 'Ad rev',
      fullLabel: 'Ad revenue today',
      value: adsDaily.today ? money(adsDaily.today.estimatedEarnings, currency) : money(0, currency),
      hint: pace ? `${fullYesterdayFormatted} full yesterday` : `Yesterday: ${fullYesterdayFormatted}`,
      progress: progressOf(
        adsDaily.today?.estimatedEarnings ?? 0,
        adsDaily.yesterday?.estimatedEarnings,
      ),
      pace,
      mtd: monthMtd.adRevenue ?? null,
    });
  } else if (adsSummary?.ok && adsSummary.estimatedEarnings !== undefined) {
    items.push({
      key: 'adRevenue',
      label: 'Ad rev',
      fullLabel: 'Ad revenue',
      value: money(adsSummary.estimatedEarnings, adsSummary.currency),
      hint:
        adsSummary.rpm === undefined
          ? 'Estimated earnings'
          : `RPM ${money(adsSummary.rpm, adsSummary.currency)}`,
      progress: null,
      pace: null,
      mtd: monthMtd.adRevenue ?? null,
    });
  }

  const azure = snapshots.azure?.data;
  const azureCost = azure?.sections?.cost;
  const or = snapshots.openrouter?.data;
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
      key: 'aiSpend',
      label: 'AI spend',
      fullLabel: 'AI spend',
      value: money(total, currency ?? 'USD'),
      hint: parts.join(' + '),
      progress: null,
      pace: null,
      mtd: monthMtd.aiSpend ?? null,
    });
  }

  return items;
}

/* ----------------------------- formatters ----------------------------- */

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function trim(value, digits = 1) {
  const rounded = Number(value.toFixed(digits));
  return rounded.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function count(value) {
  const n = num(value);
  if (n === null) return DASH;
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (abs >= 10_000) return `${trim(n / 1_000)}K`;
  return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function money(value, currency) {
  const n = num(value);
  if (n === null) return DASH;
  if (!currency) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  try {
    return n.toLocaleString('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 2,
    });
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

function percentFromRatio(value, digits = 1) {
  const n = num(value);
  if (n === null) return DASH;
  return `${trim(n * 100, digits)}%`;
}

function position(value) {
  const n = num(value);
  if (n === null) return DASH;
  return n.toFixed(1);
}

function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function periodSpan(period) {
  const start = period?.startDate ? shortDate(period.startDate) : null;
  const end = period?.endDate ? shortDate(period.endDate) : null;
  if (start && end) return `${start} – ${end}`;
  return start ?? end ?? '';
}

function progressOf(current, previous) {
  const cur = num(current);
  const prev = num(previous);
  if (cur === null || prev === null || prev <= 0) return null;
  const ratio = Math.max(0, cur / prev);
  const pct = Math.round(ratio * 100);
  return { ratio: Number(ratio.toFixed(4)), pct, text: `${pct}%` };
}

function paceOf(
  current,
  sameTimeYesterday,
  fullYesterday,
  formatValue,
  prevFetchedAt = null,
  timeZone = 'UTC',
) {
  const cur = num(current);
  const prev = num(sameTimeYesterday);
  if (cur === null || prev === null) return null;

  let direction = 'flat';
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
    full !== null && full > 0 ? Number(Math.max(0, Math.min(1, prev / full)).toFixed(4)) : null;

  const formattedPrevTime = shortDateTime(prevFetchedAt, timeZone);
  const tooltip = formattedPrevTime
    ? `Compared to ${formatValue(prev)} at ${formattedPrevTime}`
    : null;

  return {
    yesterdayValue: formatValue(prev),
    deltaText,
    direction,
    markerRatio,
    prevFetchedAt: prevFetchedAt ?? null,
    tooltip,
  };
}

function shortDateTime(iso, timeZone) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timeZone || 'UTC',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}
