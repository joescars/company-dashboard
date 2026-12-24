/**
 * Webhook notifier with format auto-detection for Discord, Slack, ntfy, and
 * generic JSON endpoints.
 *
 * SECURITY: webhook URLs often embed bearer tokens in the path (Discord/Slack).
 * This module never logs the URL and strips it from any surfaced error message.
 */

const KNOWN_FORMATS = new Set(['discord', 'slack', 'ntfy', 'json']);

const DISCORD_COLORS = {
  critical: 0xd93025,
  warning: 0xf9ab00,
  warn: 0xf9ab00,
  info: 0x0b57d0,
  ok: 0x1e8e3e,
  success: 0x1e8e3e,
};

const NTFY_PRIORITIES = {
  critical: 'urgent',
  warning: 'high',
  warn: 'high',
  info: 'default',
  ok: 'low',
  success: 'low',
};

/**
 * Determine the webhook payload format.
 * Explicit values (`discord`, `slack`, `ntfy`, `json`) override auto-detection.
 */
export function detectWebhookFormat(url, explicitFormat = 'auto') {
  const normalized = String(explicitFormat ?? 'auto').trim().toLowerCase();
  if (KNOWN_FORMATS.has(normalized)) return normalized;

  let hostname = '';
  try {
    hostname = new URL(String(url ?? '')).hostname.toLowerCase();
  } catch {
    return 'json';
  }

  if (
    hostname === 'discord.com' ||
    hostname.endsWith('.discord.com') ||
    hostname === 'discordapp.com' ||
    hostname.endsWith('.discordapp.com')
  ) {
    return 'discord';
  }

  if (hostname === 'hooks.slack.com' || hostname.endsWith('.slack.com')) {
    return 'slack';
  }

  if (hostname === 'ntfy.sh' || hostname.endsWith('.ntfy.sh')) {
    return 'ntfy';
  }

  return 'json';
}

function detailLines(details) {
  if (!details) return [];
  if (Array.isArray(details)) {
    return details
      .map((entry) => {
        if (entry === null || entry === undefined) return null;
        if (typeof entry === 'string') return entry;
        if (typeof entry === 'object' && entry.label !== undefined && entry.value !== undefined) {
          return `${entry.label}: ${entry.value}`;
        }
        return JSON.stringify(entry);
      })
      .filter(Boolean);
  }
  if (typeof details === 'object') {
    return Object.entries(details)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}: ${value}`);
  }
  return [String(details)];
}

/** Sanitize text for use in an HTTP header value (ASCII, single line). */
function headerSafe(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '-')
    .trim();
}

/** Remove any accidental occurrence of the secret webhook URL from error text. */
function redactUrl(text, url) {
  const message = String(text ?? 'unknown error');
  if (!url) return message;
  return message.split(String(url)).join('[webhook-url]');
}

export function formatDiscordPayload({
  title,
  message,
  severity = 'info',
  details = null,
  companyName = 'Company Dashboard',
  timestamp = new Date().toISOString(),
}) {
  const sev = String(severity ?? 'info').toLowerCase();
  const lines = detailLines(details);
  const description = lines.length > 0 ? `${message}\n${lines.map((line) => `- ${line}`).join('\n')}` : String(message ?? '');

  return {
    content: `**${companyName}** — ${title}`,
    embeds: [
      {
        title: String(title ?? ''),
        description,
        color: DISCORD_COLORS[sev] ?? DISCORD_COLORS.info,
        timestamp,
      },
    ],
  };
}

export function formatSlackPayload({
  title,
  message,
  details = null,
  companyName = 'Company Dashboard',
}) {
  const lines = detailLines(details);
  const parts = [`*${companyName} — ${title}*`, String(message ?? '')];
  for (const line of lines) {
    parts.push(`• ${line}`);
  }
  return { text: parts.join('\n') };
}

export function formatNtfyRequest({
  title,
  message,
  severity = 'info',
  details = null,
  companyName = 'Company Dashboard',
}) {
  const sev = String(severity ?? 'info').toLowerCase();
  const lines = detailLines(details);
  const bodyLines = [String(message ?? '')];
  for (const line of lines) {
    bodyLines.push(`- ${line}`);
  }

  return {
    headers: {
      Title: headerSafe(`${companyName}: ${title}`),
      Priority: NTFY_PRIORITIES[sev] ?? NTFY_PRIORITIES.info,
      'Content-Type': 'text/plain; charset=utf-8',
    },
    body: bodyLines.join('\n'),
  };
}

export function formatJsonPayload({
  event = 'alert',
  severity = 'info',
  title,
  message,
  companyName = 'Company Dashboard',
  timestamp = new Date().toISOString(),
  details = null,
}) {
  return {
    event,
    severity,
    title: String(title ?? ''),
    message: String(message ?? ''),
    companyName,
    timestamp,
    details: details ?? {},
  };
}

/**
 * Send a webhook notification without throwing and without logging the URL.
 * Always resolves to `{ ok: true }` or `{ ok: false, error }`.
 */
export async function sendWebhook({
  url,
  format = 'auto',
  title,
  message,
  severity = 'info',
  event = 'alert',
  details = null,
  companyName = 'Company Dashboard',
  timestamp = new Date().toISOString(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const target = String(url ?? '').trim();
  if (!target) {
    return { ok: false, error: 'ALERT_WEBHOOK_URL is not configured.' };
  }

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: 'Webhook URL is invalid.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use http or https.' };
  }

  const resolvedFormat = detectWebhookFormat(target, format);
  let headers;
  let body;

  if (resolvedFormat === 'discord') {
    headers = { 'Content-Type': 'application/json' };
    body = JSON.stringify(
      formatDiscordPayload({ title, message, severity, details, companyName, timestamp }),
    );
  } else if (resolvedFormat === 'slack') {
    headers = { 'Content-Type': 'application/json' };
    body = JSON.stringify(formatSlackPayload({ title, message, severity, details, companyName }));
  } else if (resolvedFormat === 'ntfy') {
    const req = formatNtfyRequest({ title, message, severity, details, companyName });
    headers = req.headers;
    body = req.body;
  } else {
    headers = { 'Content-Type': 'application/json' };
    body = JSON.stringify(
      formatJsonPayload({ event, severity, title, message, companyName, timestamp, details }),
    );
  }

  try {
    const response = await fetchImpl(target, {
      method: 'POST',
      headers,
      body,
    });
    if (!response?.ok) {
      return {
        ok: false,
        error: `Webhook responded with HTTP ${response?.status ?? 'error'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: redactUrl(error?.message ?? 'Webhook request failed', target),
    };
  }
}
