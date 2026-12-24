/**
 * Proactive alert rule evaluation and daily morning digest delivery.
 *
 * Reads the latest cached snapshots from SQLite (never hits upstream source
 * APIs), enforces per-rule cooldowns via `alert_history`, and delivers alerts
 * through `notifier.js`. When `ALERT_WEBHOOK_URL` is unset, evaluation is a
 * complete no-op.
 */

import {
  getSourceState,
  hasDigestForDay,
  lastAlertForRule,
  latestSnapshot,
  recordAlertSent,
  snapshotNear,
} from './db.js';
import { sendWebhook } from './notifier.js';
import { localIsoDate, monthStartIso, resolveTimeZone, shiftIsoDate } from './time.js';

const DEFAULT_COOLDOWN_MINUTES = 360;
const DEFAULT_WAF_SPIKE_MULTIPLIER = 3;
const DEFAULT_WAF_MIN_EVENTS = 1000;
const DEFAULT_SOURCE_FAIL_STREAK = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const WAF_BASELINE_WINDOW_MS = 6 * 60 * 60 * 1000;

function num(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function envNumber(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseDigestHour(env) {
  const raw = env?.DIGEST_HOUR;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) return null;
  return parsed;
}

function localHour(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hourStr = parts.find((part) => part.type === 'hour')?.value;
  return Number(hourStr ?? 0);
}

function isInCooldown(db, ruleKey, nowMs, cooldownMs) {
  if (cooldownMs <= 0) return false;
  const last = lastAlertForRule(db, ruleKey);
  if (!last?.sentAt) return false;
  const lastMs = Date.parse(last.sentAt);
  return Number.isFinite(lastMs) && nowMs - lastMs < cooldownMs;
}

function formatCount(value) {
  const n = num(value);
  if (n === null) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function formatMoney(value, currency = 'USD') {
  const n = num(value);
  if (n === null) return '—';
  try {
    return n.toLocaleString('en-US', {
      style: 'currency',
      currency: currency || 'USD',
      maximumFractionDigits: 2,
    });
  } catch {
    return `${n.toFixed(2)} ${currency || 'USD'}`;
  }
}

function openRouterMtdSpend(payload, monthStart) {
  const activity = payload?.sections?.activity?.ok ? payload.sections.activity : null;
  const dailyRows = activity?.daily ?? activity?.points ?? null;
  if (Array.isArray(dailyRows) && dailyRows.length > 0) {
    return dailyRows
      .filter((row) => typeof row?.date === 'string' && row.date >= monthStart)
      .reduce((sum, row) => sum + (num(row.usage) ?? 0), 0);
  }
  const key = payload?.sections?.key?.ok ? payload.sections.key : null;
  return num(key?.usageMonthly);
}

function adSenseMtdRevenue(payload, monthStart) {
  const mtd = payload?.sections?.mtd?.ok ? payload.sections.mtd : null;
  const summary = payload?.sections?.summary?.ok ? payload.sections.summary : null;
  const daily = payload?.sections?.daily?.ok ? payload.sections.daily : null;

  if (mtd && num(mtd.estimatedEarnings) !== null) {
    return {
      amount: num(mtd.estimatedEarnings),
      currency: mtd.currency ?? summary?.currency ?? 'USD',
    };
  }
  if (daily) {
    const rows = (daily.rows ?? daily.days ?? []).filter(
      (row) => typeof row?.date === 'string' && row.date >= monthStart,
    );
    if (rows.length > 0) {
      return {
        amount: rows.reduce((sum, row) => sum + (num(row.estimatedEarnings) ?? 0), 0),
        currency: daily.currency ?? summary?.currency ?? 'USD',
      };
    }
  }
  return null;
}

function normalizeFailStreaks(failStreaks) {
  if (!failStreaks) return [];
  if (failStreaks instanceof Map) return [...failStreaks.entries()];
  if (typeof failStreaks === 'object') return Object.entries(failStreaks);
  return [];
}

function slugify(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function mapAdSenseSeverity(value) {
  const s = String(value ?? '').toLowerCase();
  if (s.includes('severe') || s.includes('critical') || s.includes('error')) return 'critical';
  return 'warning';
}

function extractWafBlocks(cfPayload) {
  const waf = cfPayload?.sections?.waf?.ok ? cfPayload.sections.waf : null;
  if (!waf) return null;
  const byAction = Array.isArray(waf.byAction) ? waf.byAction : [];
  if (byAction.length > 0) {
    return byAction
      .filter((entry) => typeof entry?.action === 'string' && entry.action.toLowerCase().includes('block'))
      .reduce((sum, entry) => sum + (num(entry.count) ?? 0), 0);
  }
  return num(waf.totalEvents);
}

function buildDigestContent(db, { todayIso, yesterdayIso, monthStart }) {
  const ga4 = latestSnapshot(db, 'ga4')?.payload ?? null;
  const sa = latestSnapshot(db, 'simpleAnalytics')?.payload ?? null;
  const gsc = latestSnapshot(db, 'searchConsole')?.payload ?? null;
  const ads = latestSnapshot(db, 'adsense')?.payload ?? null;
  const or = latestSnapshot(db, 'openrouter')?.payload ?? null;
  const cf = latestSnapshot(db, 'cloudflare')?.payload ?? null;

  let visitors = null;
  let pageViews = null;
  if (ga4?.sections?.daily?.ok && ga4.sections.daily.yesterday) {
    visitors = num(ga4.sections.daily.yesterday.totalUsers);
    pageViews = num(ga4.sections.daily.yesterday.screenPageViews);
  } else if (sa?.sections?.daily?.ok && Array.isArray(sa.sections.daily.days)) {
    const row = sa.sections.daily.days.find((entry) => entry?.date === yesterdayIso);
    if (row) {
      visitors = num(row.visitors);
      pageViews = num(row.pageviews);
    }
  }

  let searchClicks = null;
  if (gsc?.daily?.yesterday && num(gsc.daily.yesterday.clicks) !== null) {
    searchClicks = num(gsc.daily.yesterday.clicks);
  } else if (Array.isArray(gsc?.daily?.rows)) {
    const row = gsc.daily.rows.find((entry) => entry?.date === yesterdayIso);
    if (row) searchClicks = num(row.clicks);
  }

  let adRevenue = null;
  let adCurrency = 'USD';
  const adsDaily = ads?.sections?.daily?.ok ? ads.sections.daily : null;
  const adsSummary = ads?.sections?.summary?.ok ? ads.sections.summary : null;
  if (adsDaily) {
    adCurrency = adsDaily.currency ?? adsSummary?.currency ?? 'USD';
    if (adsDaily.yesterday && num(adsDaily.yesterday.estimatedEarnings) !== null) {
      adRevenue = num(adsDaily.yesterday.estimatedEarnings);
    } else {
      const rows = adsDaily.rows ?? adsDaily.days ?? [];
      const row = rows.find((entry) => entry?.date === yesterdayIso);
      if (row) adRevenue = num(row.estimatedEarnings);
    }
  }

  const adMtd = adSenseMtdRevenue(ads, monthStart);
  const orMtd = openRouterMtdSpend(or, monthStart);
  let netMtdText = '—';
  if (adMtd !== null) {
    const netValue = adMtd.amount - (orMtd ?? 0);
    netMtdText = `${netValue >= 0 ? '+' : ''}${formatMoney(netValue, adMtd.currency)}`;
  }

  const wafBlocks = extractWafBlocks(cf);

  const details = [
    { label: 'Visitors', value: formatCount(visitors) },
    { label: 'Page views', value: formatCount(pageViews) },
    { label: 'Search clicks', value: formatCount(searchClicks) },
    { label: 'Ad revenue', value: formatMoney(adRevenue, adCurrency) },
    { label: 'Net MTD', value: netMtdText },
    { label: 'Cloudflare WAF blocks', value: formatCount(wafBlocks) },
  ];

  return {
    title: `Morning Digest (${yesterdayIso})`,
    message: `Final summary for ${yesterdayIso} (generated ${todayIso}):`,
    details,
    summary: `Daily digest for ${yesterdayIso}`,
  };
}

/**
 * Evaluate all configured alert rules and the optional daily morning digest.
 * Complete no-op when `ALERT_WEBHOOK_URL` is unset.
 */
export async function evaluateAlertsAndDigest(
  config,
  {
    env = process.env,
    now = () => new Date(),
    fetchImpl = globalThis.fetch,
    failStreaks = {},
    db = null,
    log = console,
  } = {},
) {
  const webhookUrl = String(env?.ALERT_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) {
    return { disabled: true, sent: [], skipped: [], errors: [] };
  }

  const format = env?.ALERT_WEBHOOK_FORMAT ?? 'auto';
  const companyName = config?.companyName ?? env?.COMPANY_NAME ?? 'Company Dashboard';
  const timeZone = config?.timeZone ?? resolveTimeZone(env);
  const currentDate = now();
  const nowMs = currentDate.getTime();
  const sentAt = currentDate.toISOString();
  const todayIso = localIsoDate(currentDate, timeZone);
  const yesterdayIso = shiftIsoDate(todayIso, -1);
  const monthStart = monthStartIso(currentDate, timeZone);

  const cooldownMinutes = Math.max(0, envNumber(env, 'ALERT_COOLDOWN_MINUTES', DEFAULT_COOLDOWN_MINUTES));
  const cooldownMs = cooldownMinutes * 60 * 1000;
  const wafMultiplier = envNumber(env, 'ALERT_WAF_SPIKE_MULTIPLIER', DEFAULT_WAF_SPIKE_MULTIPLIER);
  const wafMinEvents = envNumber(env, 'ALERT_WAF_MIN_EVENTS', DEFAULT_WAF_MIN_EVENTS);
  const orMinCredits = envNumber(env, 'ALERT_OPENROUTER_MIN_CREDITS', null);
  const orMonthlyBudget = envNumber(env, 'ALERT_OPENROUTER_MONTHLY_BUDGET', null);
  const sourceFailThreshold = envNumber(env, 'ALERT_SOURCE_FAIL_STREAK', DEFAULT_SOURCE_FAIL_STREAK);
  const digestHour = parseDigestHour(env);

  const sent = [];
  const skipped = [];
  const errors = [];

  async function dispatch({ ruleKey, digestDay = null, severity = 'warning', event = 'alert', title, message, details, summary, skipCooldown = false }) {
    if (!skipCooldown && isInCooldown(db, ruleKey, nowMs, cooldownMs)) {
      skipped.push({ ruleKey, reason: 'cooldown' });
      return;
    }

    const result = await sendWebhook({
      url: webhookUrl,
      format,
      title,
      message,
      severity,
      event,
      details,
      companyName,
      timestamp: sentAt,
      fetchImpl,
    });

    if (result.ok) {
      recordAlertSent(db, { ruleKey, sentAt, digestDay, summary });
      sent.push({ ruleKey, ...(digestDay ? { digestDay } : {}), summary });
    } else {
      errors.push({ ruleKey, error: result.error });
      log?.warn?.(`[alerts] failed to send ${ruleKey}: ${result.error}`);
    }
  }

  // 1. Cloudflare WAF spike
  if (wafMultiplier > 0) {
    const cf = latestSnapshot(db, 'cloudflare');
    const waf = cf?.payload?.sections?.waf?.ok ? cf.payload.sections.waf : null;
    const totalEvents = num(waf?.totalEvents);
    if (totalEvents !== null && totalEvents >= wafMinEvents) {
      const anchorMs = cf?.fetchedAt ? Date.parse(cf.fetchedAt) : nowMs;
      const targetIso = new Date((Number.isFinite(anchorMs) ? anchorMs : nowMs) - DAY_MS).toISOString();
      const prev = snapshotNear(db, 'cloudflare', targetIso, { windowMs: WAF_BASELINE_WINDOW_MS });
      const prevEvents = prev?.payload?.sections?.waf?.ok
        ? num(prev.payload.sections.waf.totalEvents)
        : null;
      if (prevEvents !== null && prevEvents > 0 && totalEvents >= prevEvents * wafMultiplier) {
        const ratio = (totalEvents / prevEvents).toFixed(1);
        const summary = `${formatCount(totalEvents)} WAF events in 24h (${ratio}x baseline ${formatCount(prevEvents)})`;
        await dispatch({
          ruleKey: 'waf_spike',
          severity: 'critical',
          title: 'Cloudflare WAF Spike',
          message: summary,
          details: [
            { label: 'Events (24h)', value: formatCount(totalEvents) },
            { label: 'Baseline (~24h ago)', value: formatCount(prevEvents) },
            { label: 'Multiplier', value: `${ratio}x (threshold ${wafMultiplier}x)` },
          ],
          summary,
        });
      }
    }
  }

  // 2. OpenRouter low credits & monthly budget
  const orSnapshot = latestSnapshot(db, 'openrouter');
  const orPayload = orSnapshot?.payload ?? null;
  if (orMinCredits !== null) {
    const remaining = orPayload?.sections?.credits?.ok
      ? num(orPayload.sections.credits.remaining)
      : null;
    if (remaining !== null && remaining < orMinCredits) {
      const summary = `OpenRouter credits remaining ${formatMoney(remaining)} (floor ${formatMoney(orMinCredits)})`;
      await dispatch({
        ruleKey: 'openrouter_low_credits',
        severity: remaining <= 0 ? 'critical' : 'warning',
        title: 'OpenRouter Credits Low',
        message: summary,
        details: [
          { label: 'Remaining', value: formatMoney(remaining) },
          { label: 'Configured floor', value: formatMoney(orMinCredits) },
        ],
        summary,
      });
    }
  }

  if (orMonthlyBudget !== null && orMonthlyBudget > 0) {
    const mtdSpend = openRouterMtdSpend(orPayload, monthStart);
    if (mtdSpend !== null && mtdSpend >= orMonthlyBudget) {
      const summary = `OpenRouter MTD spend ${formatMoney(mtdSpend)} reached budget ${formatMoney(orMonthlyBudget)}`;
      await dispatch({
        ruleKey: 'openrouter_monthly_budget',
        severity: 'warning',
        title: 'OpenRouter Monthly Budget Reached',
        message: summary,
        details: [
          { label: 'MTD spend', value: formatMoney(mtdSpend) },
          { label: 'Monthly budget', value: formatMoney(orMonthlyBudget) },
        ],
        summary,
      });
    }
  }

  // 3. AdSense health alerts (if present on snapshot)
  const adsPayload = latestSnapshot(db, 'adsense')?.payload ?? null;
  const healthAlerts = adsPayload?.sections?.health?.alerts;
  if (Array.isArray(healthAlerts) && healthAlerts.length > 0) {
    for (let i = 0; i < healthAlerts.length; i += 1) {
      const item = healthAlerts[i];
      if (!item) continue;
      const isObj = typeof item === 'object';
      const rawId = isObj ? (item.id ?? item.name ?? item.type ?? item.code ?? String(i)) : String(i);
      const ruleKey = `adsense_health:${slugify(rawId) || i}`;
      const rawTitle = isObj ? (item.title ?? item.label) : null;
      const rawType = isObj ? (item.type ?? item.code) : null;
      const messageText = isObj
        ? String(item.detail ?? item.message ?? item.label ?? item.title ?? item.type ?? 'AdSense account alert')
        : String(item);
      const severity = isObj ? mapAdSenseSeverity(item.severity) : 'warning';
      const summary = `AdSense alert: ${rawTitle ? `${rawTitle} — ${messageText}` : messageText}`;
      await dispatch({
        ruleKey,
        severity,
        title: rawTitle ? `AdSense: ${rawTitle}` : 'AdSense Health Alert',
        message: messageText,
        details: rawType ? [{ label: item.type ? 'Type' : 'Code', value: rawType }] : null,
        summary,
      });
    }
  }

  // 4. Source fail streaks
  if (sourceFailThreshold > 0) {
    for (const [sourceKey, rawCount] of normalizeFailStreaks(failStreaks)) {
      const streak = num(rawCount);
      if (streak === null || streak < sourceFailThreshold) continue;
      const state = getSourceState(db, sourceKey);
      const details = [{ label: 'Consecutive failures', value: String(streak) }];
      if (state?.lastError) details.push({ label: 'Last error', value: state.lastError });
      const summary = `${sourceKey} failed ${streak} times in a row`;
      await dispatch({
        ruleKey: `source_fail:${sourceKey}`,
        severity: 'critical',
        title: `Source Failure: ${sourceKey}`,
        message: summary,
        details,
        summary,
      });
    }
  }

  // 5. Daily morning digest
  if (digestHour !== null) {
    const currentHour = localHour(currentDate, timeZone);
    if (currentHour >= digestHour) {
      if (hasDigestForDay(db, todayIso)) {
        skipped.push({ ruleKey: 'daily_digest', reason: 'already_sent' });
      } else {
        const digest = buildDigestContent(db, { todayIso, yesterdayIso, monthStart });
        await dispatch({
          ruleKey: 'daily_digest',
          digestDay: todayIso,
          severity: 'info',
          event: 'daily_digest',
          title: digest.title,
          message: digest.message,
          details: digest.details,
          summary: digest.summary,
          skipCooldown: true,
        });
      }
    }
  }

  return { disabled: false, sent, skipped, errors };
}
