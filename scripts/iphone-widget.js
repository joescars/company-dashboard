// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: chart-line;

/**
 * Company Dashboard — iPhone Home Screen Widget (Scriptable)
 *
 * Displays the same headline stats shown at the top of your Company Dashboard:
 *   - Visitors, Page views, Search clicks, Ad revenue, and AI spend
 *   - Today vs. yesterday progress rings & same-time-yesterday pace deltas
 *   - Month-to-date totals and Net MTD (Ad revenue − AI spend)
 *
 * Setup:
 *   1. On your dashboard server, generate a token and add it to `.env`:
 *        openssl rand -hex 32
 *        WIDGET_API_TOKEN=<generated-token>
 *      Then recreate the container:
 *        docker compose up -d --build --force-recreate
 *   2. Install the free "Scriptable" app from the iOS App Store.
 *   3. Create a new script in Scriptable and paste this entire file.
 *   4. Fill in DASHBOARD_URL and WIDGET_TOKEN below.
 *   5. Add a Scriptable widget (Small, Medium, or Large) to your Home Screen,
 *      long-press it → Edit Widget → select this script.
 *
 * Tip: You can also override the URL/token per widget using the Widget
 * Parameter field in iOS as:  https://dashboard.example.com|your-token
 */

const DASHBOARD_URL = 'https://dashboard.example.com';
const WIDGET_TOKEN = 'PASTE_YOUR_WIDGET_API_TOKEN_HERE';

// Preview size when you tap "Run" inside the Scriptable app: 'small' | 'medium' | 'large'
const IN_APP_PREVIEW_SIZE = 'medium';

// ---------------------------------------------------------------------------

const { baseUrl, token } = resolveCredentials();
const widgetFamily = config.widgetFamily || IN_APP_PREVIEW_SIZE;

const { data, fromCache, error } = await loadSummary(baseUrl, token);
const widget = data
  ? buildWidget(data, { family: widgetFamily, fromCache, baseUrl })
  : buildErrorWidget(error || 'Unable to load dashboard stats.', baseUrl);

if (config.runsInWidget) {
  Script.setWidget(widget);
} else if (widgetFamily === 'small') {
  await widget.presentSmall();
} else if (widgetFamily === 'large') {
  await widget.presentLarge();
} else {
  await widget.presentMedium();
}
Script.complete();

/* ----------------------------- credentials ----------------------------- */

function resolveCredentials() {
  const param = (args.widgetParameter || '').trim();
  if (param.includes('|')) {
    const [paramUrl, paramToken] = param.split('|').map((s) => s.trim());
    return {
      baseUrl: stripTrailingSlash(paramUrl || DASHBOARD_URL),
      token: paramToken || WIDGET_TOKEN,
    };
  }
  return {
    baseUrl: stripTrailingSlash(DASHBOARD_URL),
    token: param || WIDGET_TOKEN,
  };
}

function stripTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

/* ----------------------------- networking ------------------------------ */

function cacheFilePath() {
  const fm = FileManager.local();
  return fm.joinPath(fm.documentsDirectory(), 'company-dashboard-widget-cache.json');
}

function readCache() {
  try {
    const fm = FileManager.local();
    const path = cacheFilePath();
    if (!fm.fileExists(path)) return null;
    return JSON.parse(fm.readString(path));
  } catch {
    return null;
  }
}

function writeCache(payload) {
  try {
    const fm = FileManager.local();
    fm.writeString(cacheFilePath(), JSON.stringify(payload));
  } catch {
    // Cache writes are best-effort.
  }
}

async function loadSummary(url, bearerToken) {
  if (!url || url.includes('dashboard.example.com')) {
    return { data: null, fromCache: false, error: 'Set DASHBOARD_URL at the top of this script.' };
  }
  if (!bearerToken || bearerToken === 'PASTE_YOUR_WIDGET_API_TOKEN_HERE') {
    return { data: null, fromCache: false, error: 'Set WIDGET_TOKEN at the top of this script.' };
  }

  try {
    const req = new Request(`${url}/api/widget/summary`);
    req.method = 'GET';
    req.timeoutInterval = 12;
    req.headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/json',
    };
    const json = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 200;

    if (status !== 200 || !json || json.error) {
      const msg = (json && json.message) || `HTTP ${status}`;
      const cached = readCache();
      if (cached) return { data: cached, fromCache: true, error: msg };
      return { data: null, fromCache: false, error: msg };
    }

    writeCache(json);
    return { data: json, fromCache: false, error: null };
  } catch (err) {
    const cached = readCache();
    if (cached) return { data: cached, fromCache: true, error: String(err) };
    return { data: null, fromCache: false, error: 'Network error — could not reach dashboard.' };
  }
}

/* ------------------------------- theme --------------------------------- */

function makePalette(accentHex) {
  const accent = safeColor(accentHex, '#0b57d0');
  const dark = typeof Device !== 'undefined' && Device.isUsingDarkAppearance();
  return {
    bg: Color.dynamic(new Color('#ffffff'), new Color('#14171c')),
    cardBg: Color.dynamic(new Color('#f3f6fc'), new Color('#1d222b')),
    divider: Color.dynamic(new Color('#e1e6ef'), new Color('#2b323f')),
    track: Color.dynamic(new Color('#dde3ee'), new Color('#2d3544')),
    text: Color.dynamic(new Color('#1a1d24'), new Color('#f1f4f9')),
    muted: Color.dynamic(new Color('#5e6675'), new Color('#9aa3b2')),
    accent,
    good: Color.dynamic(new Color('#137333'), new Color('#5bb974')),
    bad: Color.dynamic(new Color('#c5221f'), new Color('#f28b82')),
    tick: Color.dynamic(new Color('#1a1d24'), new Color('#ffffff')),
    // DrawContext does not resolve Color.dynamic() to dark mode automatically,
    // so provide concrete colors for offscreen ring rendering.
    drawTrack: new Color(dark ? '#2d3544' : '#dde3ee'),
    drawText: new Color(dark ? '#f1f4f9' : '#1a1d24'),
    drawGood: new Color(dark ? '#5bb974' : '#137333'),
    drawTick: new Color(dark ? '#ffffff' : '#1a1d24'),
  };
}

function safeColor(hex, fallback) {
  try {
    if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex.trim())) {
      return new Color(hex.trim());
    }
  } catch {
    // Fall through to default accent.
  }
  return new Color(fallback);
}

/* ------------------------------ widgets -------------------------------- */

function buildWidget(data, { family, fromCache, baseUrl }) {
  const palette = makePalette(data.accent);
  const w = new ListWidget();
  w.backgroundColor = palette.bg;
  w.url = baseUrl;
  // Ask iOS to refresh roughly every 15 minutes (iOS controls exact cadence).
  w.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);

  if (family === 'small') {
    w.setPadding(12, 12, 12, 12);
    renderSmall(w, data, palette, fromCache);
  } else if (family === 'large') {
    w.setPadding(14, 16, 14, 16);
    renderLarge(w, data, palette, fromCache);
  } else {
    w.setPadding(12, 14, 12, 14);
    renderMedium(w, data, palette, fromCache);
  }

  return w;
}

function renderSmall(w, data, palette, fromCache) {
  // Header
  const header = w.addStack();
  header.centerAlignContent();
  const title = header.addText(data.companyName || 'Dashboard');
  title.font = Font.boldSystemFont(12);
  title.textColor = palette.accent;
  title.lineLimit = 1;
  header.addSpacer();
  const stamp = header.addText(fromCache ? 'cached' : shortRelative(data.updatedAt));
  stamp.font = Font.systemFont(9);
  stamp.textColor = palette.muted;

  w.addSpacer(6);

  const items = visibleItems(data).slice(0, 4);
  if (items.length === 0) {
    const empty = w.addText('No stats yet');
    empty.font = Font.systemFont(12);
    empty.textColor = palette.muted;
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const row = w.addStack();
      row.centerAlignContent();

      const lbl = row.addText(item.label);
      lbl.font = Font.mediumSystemFont(11);
      lbl.textColor = palette.muted;
      lbl.lineLimit = 1;

      row.addSpacer();

      const val = row.addText(item.value);
      val.font = Font.boldSystemFont(12);
      val.textColor = palette.text;
      val.lineLimit = 1;

      if (item.pace && item.pace.direction !== 'flat') {
        row.addSpacer(4);
        const arrow = row.addText(compactDelta(item.pace.deltaText));
        arrow.font = Font.semiboldSystemFont(9);
        arrow.textColor = item.pace.direction === 'up' ? palette.good : palette.bad;
        arrow.lineLimit = 1;
      }

      if (i < items.length - 1) w.addSpacer(4);
    }
  }

  w.addSpacer();

  // Footer
  const footer = w.addStack();
  footer.centerAlignContent();
  if (data.month && data.month.net) {
    const netLbl = footer.addText('Net MTD');
    netLbl.font = Font.mediumSystemFont(10);
    netLbl.textColor = palette.muted;
    footer.addSpacer();
    const netVal = footer.addText(data.month.net.value);
    netVal.font = Font.boldSystemFont(11);
    netVal.textColor = data.month.net.negative ? palette.bad : palette.good;
  } else if (data.month) {
    const m = footer.addText(`${data.month.shortLabel} · ${data.month.pct}%`);
    m.font = Font.systemFont(10);
    m.textColor = palette.muted;
  }
}

function renderMedium(w, data, palette, fromCache) {
  // Header
  const header = w.addStack();
  header.centerAlignContent();

  const title = header.addText(data.companyName || 'Dashboard');
  title.font = Font.boldSystemFont(13);
  title.textColor = palette.accent;
  title.lineLimit = 1;

  header.addSpacer();

  if (data.month) {
    const monthPill = header.addText(
      `Day ${data.month.dayOfMonth}/${data.month.daysInMonth} (${data.month.pct}%)`,
    );
    monthPill.font = Font.mediumSystemFont(10);
    monthPill.textColor = palette.muted;
    header.addSpacer(8);
  }

  const stamp = header.addText(fromCache ? 'cached' : shortRelative(data.updatedAt));
  stamp.font = Font.systemFont(10);
  stamp.textColor = palette.muted;

  w.addSpacer(8);

  const items = visibleItems(data).slice(0, 4);
  if (items.length === 0) {
    const empty = w.addText('No data fetched yet. Open the dashboard to refresh.');
    empty.font = Font.systemFont(12);
    empty.textColor = palette.muted;
    w.addSpacer();
    return;
  }

  // Adaptive grid: 2x2 for <=4 items, or 3-on-top + 2-on-bottom for 5 items
  const rows =
    items.length <= 2
      ? [items]
      : items.length <= 4
        ? [items.slice(0, 2), items.slice(2, 4)]
        : [items.slice(0, 3), items.slice(3, 5)];

  for (let r = 0; r < rows.length; r++) {
    const rowStack = w.addStack();
    rowStack.layoutHorizontally();
    rowStack.spacing = 8;

    for (const item of rows[r]) {
      const card = rowStack.addStack();
      card.layoutHorizontally();
      card.centerAlignContent();
      card.backgroundColor = palette.cardBg;
      card.cornerRadius = 10;
      card.setPadding(6, 8, 6, 8);

      if (item.progress) {
        const ringImg = drawProgressRing(item.progress.ratio, item.progress.text, {
          size: 32,
          strokeWidth: 3.5,
          markerRatio: item.pace ? item.pace.markerRatio : null,
          palette,
        });
        const imgEl = card.addImage(ringImg);
        imgEl.imageSize = new Size(32, 32);
        card.addSpacer(7);
      }

      const col = card.addStack();
      col.layoutVertically();

      const lbl = col.addText(item.label);
      lbl.font = Font.mediumSystemFont(10);
      lbl.textColor = palette.muted;
      lbl.lineLimit = 1;

      const valRow = col.addStack();
      valRow.centerAlignContent();
      const val = valRow.addText(item.value);
      val.font = Font.boldSystemFont(14);
      val.textColor = palette.text;
      val.lineLimit = 1;
      val.minimumScaleFactor = 0.75;

      if (item.pace) {
        valRow.addSpacer(4);
        const pace = valRow.addText(compactDelta(item.pace.deltaText));
        pace.font = Font.semiboldSystemFont(9);
        pace.textColor = paceColor(item.pace.direction, palette);
        pace.lineLimit = 1;
      }

      if (item.mtd) {
        const mtd = col.addText(`MTD ${item.mtd.value}`);
        mtd.font = Font.systemFont(9);
        mtd.textColor =
          item.mtd.tone === 'good'
            ? palette.good
            : item.mtd.tone === 'bad'
              ? palette.bad
              : palette.muted;
        mtd.lineLimit = 1;
      }

      card.addSpacer();
    }

    if (r < rows.length - 1) w.addSpacer(6);
  }

  w.addSpacer();

  // Footer
  if (data.month && data.month.net) {
    const footer = w.addStack();
    footer.centerAlignContent();
    const netText = footer.addText(`Net MTD: ${data.month.net.value}`);
    netText.font = Font.boldSystemFont(11);
    netText.textColor = data.month.net.negative ? palette.bad : palette.good;
    footer.addSpacer();
    const breakdown = footer.addText(data.month.net.breakdown);
    breakdown.font = Font.systemFont(10);
    breakdown.textColor = palette.muted;
    breakdown.lineLimit = 1;
    breakdown.minimumScaleFactor = 0.8;
  }
}

function renderLarge(w, data, palette, fromCache) {
  // Header
  const header = w.addStack();
  header.centerAlignContent();

  const title = header.addText(data.companyName || 'Dashboard');
  title.font = Font.boldSystemFont(15);
  title.textColor = palette.accent;
  title.lineLimit = 1;

  header.addSpacer();

  const stamp = header.addText(fromCache ? 'Offline cache' : `Updated ${shortRelative(data.updatedAt)}`);
  stamp.font = Font.systemFont(10);
  stamp.textColor = palette.muted;

  if (data.month) {
    w.addSpacer(3);
    const sub = w.addStack();
    sub.centerAlignContent();
    const monthTxt = sub.addText(
      `${data.month.label} · Day ${data.month.dayOfMonth} of ${data.month.daysInMonth} (${data.month.pct}%)`,
    );
    monthTxt.font = Font.mediumSystemFont(10);
    monthTxt.textColor = palette.muted;
  }

  w.addSpacer(10);

  const items = visibleItems(data).slice(0, 4);
  if (items.length === 0) {
    const empty = w.addText('No data fetched yet. Open the dashboard to refresh.');
    empty.font = Font.systemFont(13);
    empty.textColor = palette.muted;
    w.addSpacer();
    return;
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const row = w.addStack();
    row.layoutHorizontally();
    row.centerAlignContent();
    row.backgroundColor = palette.cardBg;
    row.cornerRadius = 10;
    row.setPadding(7, 10, 7, 10);

    if (item.progress) {
      const ringImg = drawProgressRing(item.progress.ratio, item.progress.text, {
        size: 38,
        strokeWidth: 4,
        markerRatio: item.pace ? item.pace.markerRatio : null,
        palette,
      });
      const imgEl = row.addImage(ringImg);
      imgEl.imageSize = new Size(38, 38);
      row.addSpacer(10);
    }

    const left = row.addStack();
    left.layoutVertically();

    const lbl = left.addText(item.fullLabel || item.label);
    lbl.font = Font.mediumSystemFont(11);
    lbl.textColor = palette.muted;
    lbl.lineLimit = 1;

    const valRow = left.addStack();
    valRow.centerAlignContent();
    const val = valRow.addText(item.value);
    val.font = Font.boldSystemFont(16);
    val.textColor = palette.text;
    val.lineLimit = 1;

    if (item.pace) {
      valRow.addSpacer(6);
      const pace = valRow.addText(item.pace.deltaText);
      pace.font = Font.semiboldSystemFont(10);
      pace.textColor = paceColor(item.pace.direction, palette);
      pace.lineLimit = 1;
    }

    const subText = item.pace
      ? `${item.pace.yesterdayValue} same time · ${String(item.hint || '').replace(' full yesterday', ' yest.')}`
      : item.hint;
    if (subText) {
      const hint = left.addText(subText);
      hint.font = Font.systemFont(9);
      hint.textColor = palette.muted;
      hint.lineLimit = 1;
      hint.minimumScaleFactor = 0.85;
    }

    row.addSpacer();

    if (item.mtd) {
      const right = row.addStack();
      right.layoutVertically();
      const mtdVal = right.addText(item.mtd.value);
      mtdVal.font = Font.boldSystemFont(12);
      mtdVal.rightAlignText();
      mtdVal.textColor =
        item.mtd.tone === 'good'
          ? palette.good
          : item.mtd.tone === 'bad'
            ? palette.bad
            : palette.text;
      mtdVal.lineLimit = 1;

      const mtdLbl = right.addText(item.mtd.label);
      mtdLbl.font = Font.systemFont(9);
      mtdLbl.rightAlignText();
      mtdLbl.textColor = palette.muted;
      mtdLbl.lineLimit = 1;
    }

    if (i < items.length - 1) w.addSpacer(6);
  }

  w.addSpacer();

  if (data.month && data.month.net) {
    const footer = w.addStack();
    footer.centerAlignContent();
    const netText = footer.addText(`Net MTD: ${data.month.net.value}`);
    netText.font = Font.boldSystemFont(12);
    netText.textColor = data.month.net.negative ? palette.bad : palette.good;
    footer.addSpacer();
    const breakdown = footer.addText(data.month.net.breakdown);
    breakdown.font = Font.systemFont(11);
    breakdown.textColor = palette.muted;
    breakdown.lineLimit = 1;
  }
}

function buildErrorWidget(message, baseUrl) {
  const palette = makePalette('#0b57d0');
  const w = new ListWidget();
  w.backgroundColor = palette.bg;
  w.setPadding(14, 14, 14, 14);
  if (baseUrl && !baseUrl.includes('dashboard.example.com')) {
    w.url = baseUrl;
  }

  const title = w.addText('Company Dashboard');
  title.font = Font.boldSystemFont(13);
  title.textColor = palette.accent;
  w.addSpacer(6);

  const body = w.addText(message);
  body.font = Font.systemFont(11);
  body.textColor = palette.muted;
  w.addSpacer();
  return w;
}

/* ----------------------------- ring drawing ---------------------------- */

function drawProgressRing(ratio, centerText, { size, strokeWidth, markerRatio, palette }) {
  const ctx = new DrawContext();
  ctx.size = new Size(size, size);
  ctx.opaque = false;
  ctx.respectScreenScale = true;

  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2 - strokeWidth - 1;
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
  const beat = Number(ratio) >= 1;

  // Track circle
  ctx.setStrokeColor(palette.drawTrack);
  ctx.setLineWidth(strokeWidth);
  ctx.strokeEllipse(new Rect(cx - radius, cy - radius, radius * 2, radius * 2));

  // Progress arc (sampled polyline for crisp cross-iOS rendering)
  if (clamped > 0) {
    const steps = Math.max(8, Math.round(clamped * 64));
    const startAngle = -Math.PI / 2;
    const endAngle = startAngle + clamped * Math.PI * 2;
    const path = new Path();
    for (let i = 0; i <= steps; i++) {
      const angle = startAngle + ((endAngle - startAngle) * i) / steps;
      const x = cx + radius * Math.cos(angle);
      const y = cy + radius * Math.sin(angle);
      if (i === 0) path.move(new Point(x, y));
      else path.addLine(new Point(x, y));
    }
    ctx.addPath(path);
    ctx.setStrokeColor(beat ? palette.drawGood : palette.accent);
    ctx.setLineWidth(strokeWidth);
    ctx.strokePath();
  }

  // Same-time-yesterday tick mark
  if (typeof markerRatio === 'number' && Number.isFinite(markerRatio)) {
    const m = Math.max(0, Math.min(1, markerRatio));
    const angle = -Math.PI / 2 + m * Math.PI * 2;
    const tick = new Path();
    tick.move(new Point(cx + (radius - 2.5) * Math.cos(angle), cy + (radius - 2.5) * Math.sin(angle)));
    tick.addLine(new Point(cx + (radius + 2.5) * Math.cos(angle), cy + (radius + 2.5) * Math.sin(angle)));
    ctx.addPath(tick);
    ctx.setStrokeColor(palette.drawTick);
    ctx.setLineWidth(1.6);
    ctx.strokePath();
  }

  // Center percentage label
  const fontSize = size >= 36 ? 9.5 : 8.5;
  ctx.setFont(Font.boldSystemFont(fontSize));
  ctx.setTextColor(palette.drawText);
  ctx.setTextAlignedCenter();
  const textHeight = fontSize + 3;
  ctx.drawTextInRect(
    String(centerText || ''),
    new Rect(0, cy - textHeight / 2, size, textHeight),
  );

  return ctx.getImage();
}

/* ------------------------------- helpers ------------------------------- */

function visibleItems(data) {
  return (data.items || []).filter((item) => item.key !== 'aiSpend');
}

function paceColor(direction, palette) {
  if (direction === 'up') return palette.good;
  if (direction === 'down') return palette.bad;
  return palette.muted;
}

function compactDelta(deltaText) {
  return String(deltaText || '').replace(/\s+/g, '');
}

function shortRelative(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const mins = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}
