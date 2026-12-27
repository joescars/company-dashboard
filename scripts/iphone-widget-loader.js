// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: blue; icon-glyph: chart-line;

/**
 * Company Dashboard — Auto-Sync iPhone Widget Loader (Scriptable)
 *
 * Paste this tiny loader into Scriptable ONCE. On each refresh it checks
 * `${DASHBOARD_URL}/api/widget/script` using ETag caching, downloads any
 * updated widget layout automatically, and runs it — falling back to the
 * last cached copy when offline.
 *
 * Setup:
 *   1. Fill in DASHBOARD_URL and WIDGET_TOKEN below (or pass them via the
 *      iOS Widget Parameter as `https://dashboard.example.com|your-token`).
 *   2. Add a Scriptable widget (Small, Medium, or Large) to your Home Screen,
 *      long-press it → Edit Widget → select this script.
 */

const DASHBOARD_URL = 'https://dashboard.example.com';
const WIDGET_TOKEN = 'PASTE_YOUR_WIDGET_API_TOKEN_HERE';

// Preview size when you tap "Run" inside the Scriptable app: 'small' | 'medium' | 'large'
const IN_APP_PREVIEW_SIZE = 'large';

// ---------------------------------------------------------------------------

const { baseUrl, token } = resolveCredentials();

if (!baseUrl || baseUrl.includes('dashboard.example.com')) {
  await presentError('Set DASHBOARD_URL at the top of this loader script.');
  Script.complete();
} else if (!token || token === 'PASTE_YOUR_WIDGET_API_TOKEN_HERE') {
  await presentError('Set WIDGET_TOKEN at the top of this loader script.');
  Script.complete();
} else {
  const { code, error } = await loadWidgetScript(baseUrl, token);
  if (!code) {
    await presentError(error || 'Could not download widget script.');
    Script.complete();
  } else {
    globalThis.__WIDGET_OVERRIDE__ = {
      baseUrl,
      token,
      inAppPreviewSize: IN_APP_PREVIEW_SIZE,
    };
    const run = new Function(`return (async () => {\n${code}\n})();`);
    await run();
  }
}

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

async function loadWidgetScript(url, bearerToken) {
  const fm = FileManager.local();
  const dir = fm.documentsDirectory();
  const codePath = fm.joinPath(dir, 'company-dashboard-widget-code.js');
  const etagPath = fm.joinPath(dir, 'company-dashboard-widget-etag.txt');

  const cachedCode = fm.fileExists(codePath) ? fm.readString(codePath) : null;
  const cachedEtag = fm.fileExists(etagPath) ? fm.readString(etagPath).trim() : null;

  try {
    const req = new Request(`${url}/api/widget/script`);
    req.method = 'GET';
    req.timeoutInterval = 10;
    const headers = {
      Authorization: `Bearer ${bearerToken}`,
      Accept: 'application/javascript',
    };
    if (cachedCode && cachedEtag) {
      headers['If-None-Match'] = cachedEtag;
    }
    req.headers = headers;

    const body = await req.loadString();
    const status = req.response ? req.response.statusCode : 200;

    if (status === 304 && cachedCode) {
      return { code: cachedCode, error: null };
    }

    if (status === 200 && body && body.includes('buildWidget')) {
      try {
        fm.writeString(codePath, body);
        const respHeaders = (req.response && req.response.headers) || {};
        const newEtag = respHeaders.ETag || respHeaders.etag || '';
        if (newEtag) fm.writeString(etagPath, String(newEtag));
      } catch {
        // Cache writes are best-effort.
      }
      return { code: body, error: null };
    }

    if (cachedCode) return { code: cachedCode, error: null };
    return { code: null, error: `Widget sync failed (HTTP ${status}).` };
  } catch (err) {
    if (cachedCode) return { code: cachedCode, error: null };
    return { code: null, error: `Widget sync network error: ${String(err)}` };
  }
}

async function presentError(message) {
  const w = new ListWidget();
  w.backgroundColor = Color.dynamic(new Color('#ffffff'), new Color('#14171c'));
  w.setPadding(14, 14, 14, 14);
  const title = w.addText('Company Dashboard');
  title.font = Font.boldSystemFont(13);
  title.textColor = new Color('#0b57d0');
  w.addSpacer(6);
  const body = w.addText(message);
  body.font = Font.systemFont(11);
  body.textColor = Color.dynamic(new Color('#5e6675'), new Color('#9aa3b2'));
  w.addSpacer();

  const family = config.widgetFamily || IN_APP_PREVIEW_SIZE;
  if (config.runsInWidget) Script.setWidget(w);
  else if (family === 'small') await w.presentSmall();
  else if (family === 'large') await w.presentLarge();
  else await w.presentMedium();
}
