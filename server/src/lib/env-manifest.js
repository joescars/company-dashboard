/**
 * The environment manifest.
 *
 * Every variable the dashboard understands, grouped the way the operator
 * thinks about them. This list is the single source of truth for the admin
 * page: it drives the set/not-set table and the documentation shown beside
 * each row (what the setting does and where to find or generate it).
 *
 * SECURITY: this module only ever describes *names* and static documentation.
 * It never holds, reads or returns a value. The admin route reports whether a
 * variable is set by checking `Boolean(process.env[name])` — the value itself
 * never leaves the process.
 *
 * `live: true` means the variable is read per request and a write takes effect
 * immediately. `live: false` means it is read at boot, so a change needs a
 * restart. Almost everything here is boot-time because the config layer and
 * the session middleware resolve once at startup.
 */

export const ENV_GROUPS = [
  {
    id: 'company',
    label: 'Company & branding',
    description:
      'Customizes the dashboard header, browser tab, theme accent, and report links. No company details are baked into the image — all fields are optional.',
    variables: [
      {
        name: 'COMPANY_NAME',
        description:
          'Display name shown in the top navigation bar and browser tab title (defaults to "Company Dashboard").',
        howToGet:
          'Choose any display name for your organization or project. No external service is needed.',
        example: 'Acme Inc',
        live: false,
      },
      {
        name: 'COMPANY_SITE_URL',
        description:
          'Your primary website URL. Used to label links, build report links, and as the default hostname filter for Cloudflare Web Analytics.',
        howToGet:
          'Enter the canonical URL of the site this dashboard monitors, including https://.',
        example: 'https://example.com',
        live: false,
      },
      {
        name: 'COMPANY_LOGO_URL',
        description:
          'Optional logo image displayed in the header next to your company name.',
        howToGet:
          'Provide a full HTTPS image URL (PNG, SVG, or WebP) or a path served by this dashboard.',
        example: 'https://example.com/logo.svg',
        live: false,
      },
      {
        name: 'COMPANY_THEME_ACCENT',
        description:
          'Material 3 accent color used for buttons, charts, and active indicators (defaults to #0b57d0).',
        howToGet:
          'Pick any 6-digit hex color code (for example, your brand primary color).',
        example: '#0b57d0',
        live: false,
      },
    ],
  },
  {
    id: 'app',
    label: 'Application',
    description:
      'Core server, session cookie security, and reporting timezone settings.',
    variables: [
      {
        name: 'PORT',
        description:
          'TCP port the HTTP server listens on inside the container (defaults to 8080).',
        howToGet:
          'Leave at 8080 unless you also update the port mapping in Docker or your reverse proxy.',
        example: '8080',
        live: false,
      },
      {
        name: 'NODE_ENV',
        description:
          'Runtime mode. Setting this to "production" enables Secure session cookies and production logging.',
        howToGet:
          'Set to "production" in deployed environments, or "development" when running locally.',
        example: 'production',
        live: false,
      },
      {
        name: 'SESSION_SECRET',
        description:
          'Cryptographic secret used to sign browser session cookies. If left unset, an ephemeral secret is generated at boot and everyone is signed out on restart.',
        howToGet:
          'Generate a random 64-character hex string in your terminal with: openssl rand -hex 32',
        live: false,
      },
      {
        name: 'COOKIE_SECURE',
        description:
          'Controls the Secure flag on session cookies. Defaults to true when NODE_ENV=production so cookies are only sent over HTTPS.',
        howToGet:
          'Leave unset in production. Set to "false" only when testing over plain http://localhost to avoid a login redirect loop.',
        example: 'false',
        live: false,
      },
      {
        name: 'TIMEZONE',
        description:
          'IANA time zone used to compute "Today", "Yesterday", and month-to-date reporting windows across sources (falls back to TZ, then UTC).',
        howToGet:
          'Use a standard IANA time zone identifier such as America/New_York, Europe/London, or UTC.',
        example: 'America/New_York',
        live: false,
      },
    ],
  },
  {
    id: 'login',
    label: 'Login (Google OAuth)',
    description:
      'Controls who can sign in to the dashboard. This is separate from the Google service account used to fetch analytics data.',
    variables: [
      {
        name: 'GOOGLE_CLIENT_ID',
        description:
          'OAuth 2.0 client ID used to authenticate operators via "Sign in with Google". Also reused by AdSense OAuth unless ADSENSE_CLIENT_ID is set.',
        howToGet:
          'In Google Cloud Console, configure APIs & Services → OAuth consent screen, then go to APIs & Services → Credentials → Create credentials → OAuth client ID → Web application, and copy the Client ID.',
        example: '1234567890-xxxx.apps.googleusercontent.com',
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
        docsLabel: 'Google Cloud Credentials',
        live: false,
      },
      {
        name: 'GOOGLE_CLIENT_SECRET',
        description:
          'OAuth 2.0 client secret paired with GOOGLE_CLIENT_ID to complete the Google sign-in flow.',
        howToGet:
          'Copied from the same Web application OAuth client in Google Cloud Console → APIs & Services → Credentials.',
        example: 'GOCSPX-xxxxxxxxxxxx',
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
        docsLabel: 'Google Cloud Credentials',
        live: false,
      },
      {
        name: 'GOOGLE_CALLBACK_URL',
        description:
          'Full OAuth redirect URI where Google sends users back after signing in. Must match the Authorized redirect URI registered in Google Cloud character-for-character.',
        howToGet:
          'Use your dashboard origin followed by /auth/google/callback, and add the exact same URL under Authorized redirect URIs on your OAuth client in Google Cloud Console.',
        example: 'https://dashboard.example.com/auth/google/callback',
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
        docsLabel: 'Google Cloud Credentials',
        live: false,
      },
      {
        name: 'ADMIN_EMAILS',
        description:
          'Comma-separated allowlist of Google email addresses permitted to sign in and access this Environment page. Re-checked on every login.',
        howToGet:
          'Enter the Google account email address(es) of operators who should have access, separated by commas.',
        example: 'you@example.com,teammate@example.com',
        live: false,
      },
    ],
  },
  {
    id: 'google',
    label: 'Google service account',
    description:
      'A single robot identity used to read Google Search Console and Google Analytics 4 data without expiring personal tokens.',
    variables: [
      {
        name: 'GOOGLE_SERVICE_ACCOUNT_JSON_BASE64',
        description:
          'Base64-encoded JSON key for a Google Cloud service account. Enables Search Console and GA4 once their property IDs are also configured.',
        howToGet:
          'In Google Cloud Console: enable "Google Search Console API" and "Google Analytics Data API" under APIs & Services → Library. Then go to IAM & Admin → Service Accounts → Create service account (no project IAM role needed) → Keys → Add key → Create new key → JSON. Encode the downloaded file to one line with: base64 -w0 service-account.json (macOS: base64 -i service-account.json), and invite the service account email to each Search Console property and GA4 property.',
        docsUrl: 'https://console.cloud.google.com/iam-admin/serviceaccounts',
        docsLabel: 'Google Cloud Service Accounts',
        live: false,
      },
    ],
  },
  {
    id: 'searchConsole',
    label: 'Google Search Console',
    description:
      'Enables the Search Console tile (28-day and daily clicks, impressions, CTR, average position, top queries, and top pages). Requires GOOGLE_SERVICE_ACCOUNT_JSON_BASE64.',
    variables: [
      {
        name: 'GSC_SITE_URL',
        description:
          'Exact Search Console property identifier to query. Domain properties and URL-prefix properties are not interchangeable.',
        howToGet:
          'Open Google Search Console and copy the property string verbatim from the top-left property selector ("sc-domain:example.com" for a Domain property, or "https://example.com/" with trailing slash for a URL-prefix property). Also add the service account email under Settings → Users and permissions with Restricted or Full access.',
        example: 'sc-domain:example.com',
        docsUrl: 'https://search.google.com/search-console',
        docsLabel: 'Google Search Console',
        live: false,
      },
    ],
  },
  {
    id: 'ga4',
    label: 'Google Analytics 4',
    description:
      'Enables the GA4 tile (today, yesterday, MTD, and 28-day users, sessions, pageviews, engagement, top pages, and top referrers). Requires GOOGLE_SERVICE_ACCOUNT_JSON_BASE64.',
    variables: [
      {
        name: 'GA4_PROPERTY_ID',
        description:
          'Numeric GA4 Property ID to query via the Google Analytics Data API (not the "G-XXXXXXX" measurement ID).',
        howToGet:
          'In Google Analytics, open Admin → Property settings → Property details and copy the numeric Property ID. Also add the service account email under Admin → Property access management with the Viewer role (must be granted at the property level, not just the account level).',
        example: '123456789',
        docsUrl: 'https://analytics.google.com/',
        docsLabel: 'Google Analytics',
        live: false,
      },
    ],
  },
  {
    id: 'adsense',
    label: 'Google AdSense',
    description:
      'Enables the AdSense tile (estimated earnings, page views, impressions, clicks, and RPM). AdSense Management API v2 requires a user OAuth 2.0 refresh token with the adsense.readonly scope.',
    variables: [
      {
        name: 'ADSENSE_ACCOUNT_ID',
        description:
          'Your AdSense publisher account ID used to fetch earnings and traffic reports.',
        howToGet:
          'In Google AdSense, open Account → Settings → Account information and copy your Publisher ID (include the "pub-" prefix). The helper script scripts/adsense-oauth-setup.mjs also prints this automatically.',
        example: 'pub-1234567890123456',
        docsUrl: 'https://www.google.com/adsense/',
        docsLabel: 'Google AdSense',
        live: false,
      },
      {
        name: 'ADSENSE_REFRESH_TOKEN',
        description:
          'Long-lived OAuth 2.0 refresh token with the adsense.readonly scope so the dashboard can fetch AdSense API v2 reports automatically.',
        howToGet:
          'Enable "AdSense Management API" in Google Cloud Console, add http://127.0.0.1:8787/callback as an Authorized redirect URI on your OAuth client, then run: node --env-file=.env scripts/adsense-oauth-setup.mjs and approve access in your browser.',
        docsUrl: 'https://console.cloud.google.com/apis/library/adsense.googleapis.com',
        docsLabel: 'AdSense Management API',
        live: false,
      },
      {
        name: 'ADSENSE_CLIENT_ID',
        description:
          'Optional OAuth 2.0 client ID dedicated to AdSense. When unset, the dashboard reuses GOOGLE_CLIENT_ID.',
        howToGet:
          'Only needed if your AdSense OAuth client lives in a different Google Cloud project than your login OAuth client. Create or copy it from Google Cloud Console → APIs & Services → Credentials.',
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
        docsLabel: 'Google Cloud Credentials',
        live: false,
      },
      {
        name: 'ADSENSE_CLIENT_SECRET',
        description:
          'Optional OAuth 2.0 client secret paired with ADSENSE_CLIENT_ID. When unset, the dashboard reuses GOOGLE_CLIENT_SECRET.',
        howToGet:
          'Only needed if you set a separate ADSENSE_CLIENT_ID. Copy the client secret from the same OAuth client in Google Cloud Console → APIs & Services → Credentials.',
        docsUrl: 'https://console.cloud.google.com/apis/credentials',
        docsLabel: 'Google Cloud Credentials',
        live: false,
      },
    ],
  },
  {
    id: 'simpleAnalytics',
    label: 'Simple Analytics',
    description:
      'Enables the Simple Analytics tile (cookie-free visitors, pageviews, time on page, and daily trend). Both fields are required to activate this source.',
    variables: [
      {
        name: 'SIMPLE_ANALYTICS_SITE',
        description:
          'Domain identifier for the website you want to report on in Simple Analytics.',
        howToGet:
          'Copy the site hostname exactly as it appears in your Simple Analytics dashboard (match whether www is included or omitted).',
        example: 'example.com',
        docsUrl: 'https://dashboard.simpleanalytics.com/',
        docsLabel: 'Simple Analytics Dashboard',
        live: false,
      },
      {
        name: 'SIMPLE_ANALYTICS_API_KEY',
        description:
          'API key authenticating requests to the Simple Analytics stats endpoint.',
        howToGet:
          'In Simple Analytics, open Settings → API keys and generate a new API key (requires a Simple Analytics plan with API access).',
        example: 'sa_api_key_xxxxxxxx',
        docsUrl: 'https://dashboard.simpleanalytics.com/account#api',
        docsLabel: 'Simple Analytics API Keys',
        live: false,
      },
    ],
  },
  {
    id: 'azure',
    label: 'Azure (Foundry / Cost Management)',
    description:
      'Enables the Azure tile (subscription billing spend from Cost Management and per-resource AI telemetry from Azure Monitor). Requires a Microsoft Entra ID service principal with Cost Management Reader on the subscription and Monitoring Reader on each resource.',
    variables: [
      {
        name: 'AZURE_TENANT_ID',
        description:
          'Microsoft Entra ID directory (tenant) UUID that owns your service principal.',
        howToGet:
          'In the Azure Portal, open Microsoft Entra ID → App registrations → New registration (or select your existing app) and copy the Directory (tenant) ID from the Overview page.',
        example: '00000000-0000-0000-0000-000000000000',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
        docsLabel: 'Azure App Registrations',
        live: false,
      },
      {
        name: 'AZURE_CLIENT_ID',
        description:
          'Application (client) UUID of the service principal used to authenticate to Azure Management APIs.',
        howToGet:
          'Copy the Application (client) ID from the Overview page of your App registration in Microsoft Entra ID.',
        example: '00000000-0000-0000-0000-000000000000',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
        docsLabel: 'Azure App Registrations',
        live: false,
      },
      {
        name: 'AZURE_CLIENT_SECRET',
        description:
          'Client secret password for the service principal to obtain OAuth 2.0 access tokens.',
        howToGet:
          'In your App registration, open Certificates & secrets → New client secret, and copy the secret Value immediately (not the Secret ID — the Value is hidden after you leave the page).',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
        docsLabel: 'Azure App Registrations',
        live: false,
      },
      {
        name: 'AZURE_SUBSCRIPTION_ID',
        description:
          'Azure subscription UUID queried for Cost Management spend and billing totals.',
        howToGet:
          'In the Azure Portal, open Subscriptions → select your subscription → copy the Subscription ID from Overview. Also assign the "Cost Management Reader" role to your app registration under Access control (IAM).',
        example: '00000000-0000-0000-0000-000000000000',
        docsUrl: 'https://portal.azure.com/#view/Microsoft_Azure_Billing/SubscriptionsBlade',
        docsLabel: 'Azure Subscriptions',
        live: false,
      },
      {
        name: 'AZURE_RESOURCE_IDS',
        description:
          'Comma-separated full Azure Resource Manager IDs for the AI / Foundry resources to pull Azure Monitor usage metrics from.',
        howToGet:
          'Open each resource in the Azure Portal → Properties → copy the full Resource ID (starting with /subscriptions/...). Also assign the "Monitoring Reader" role to your app registration under Access control (IAM) on each resource.',
        example:
          '/subscriptions/.../resourceGroups/.../providers/Microsoft.CognitiveServices/accounts/my-ai',
        docsUrl: 'https://portal.azure.com/',
        docsLabel: 'Azure Portal',
        live: false,
      },
      {
        name: 'AZURE_BILLING_DAY_OF_MONTH',
        description:
          'Day of the month (1–28) when your Azure billing cycle resets (defaults to 1). Used to align billing-period spend calculations.',
        howToGet:
          'Check your billing period start date in Azure Portal → Cost Management + Billing → Invoices, or leave at 1 for calendar-month billing.',
        example: '1',
        live: false,
      },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    description:
      'Enables the OpenRouter tile (per-key usage, optional account credit balance, and 30-day per-model spend breakdown).',
    variables: [
      {
        name: 'OPENROUTER_API_KEY',
        description:
          'Standard OpenRouter API key. Required to enable the OpenRouter tile and fetch per-key usage and limits.',
        howToGet:
          'Sign in to OpenRouter, open Settings → API Keys → Create Key, and copy the generated key.',
        example: 'sk-or-v1-xxxxxxxx',
        docsUrl: 'https://openrouter.ai/settings/keys',
        docsLabel: 'OpenRouter API Keys',
        live: false,
      },
      {
        name: 'OPENROUTER_MANAGEMENT_KEY',
        description:
          'Optional provisioning/management key. Unlocks account-wide credit balance and 30-day per-model activity (not a substitute for OPENROUTER_API_KEY).',
        howToGet:
          'In OpenRouter, open Settings → Provisioning Keys → Create Provisioning Key and copy the secret. Leave blank if you only want per-key usage.',
        docsUrl: 'https://openrouter.ai/settings/provisioning-keys',
        docsLabel: 'OpenRouter Provisioning Keys',
        live: false,
      },
    ],
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare',
    description:
      'Enables up to five Cloudflare sections depending on which IDs you provide: Edge HTTP/CDN traffic and 24h WAF (Zone ID), plus Web Analytics, 7d Workers, and Pages deployments (Account ID).',
    variables: [
      {
        name: 'CLOUDFLARE_API_TOKEN',
        description:
          'Scoped read-only Cloudflare Bearer token used to query GraphQL Analytics and Pages REST endpoints.',
        howToGet:
          'In the Cloudflare Dashboard, open My Profile → API Tokens → Create Token → Create Custom Token. Grant Read permissions for the sections you use: Zone → Analytics → Read (traffic & WAF), Account → Account Analytics → Read (Web Analytics & Workers), and Account → Cloudflare Pages → Read (Pages). Scope to your account/zone and copy the token once.',
        docsUrl: 'https://dash.cloudflare.com/profile/api-tokens',
        docsLabel: 'Cloudflare API Tokens',
        live: false,
      },
      {
        name: 'CLOUDFLARE_ZONE_ID',
        description:
          'Cloudflare Zone ID for your domain. Enables the Edge HTTP/CDN traffic (28d/daily) and WAF firewall events (24h) sections.',
        howToGet:
          'Open your domain in the Cloudflare Dashboard and copy the Zone ID from the API card on the right side of the Overview page.',
        example: '0123456789abcdef0123456789abcdef',
        docsUrl: 'https://dash.cloudflare.com/',
        docsLabel: 'Cloudflare Dashboard',
        live: false,
      },
      {
        name: 'CLOUDFLARE_ACCOUNT_ID',
        description:
          'Cloudflare Account ID. Enables the Web Analytics (28d visits & referrers), Workers (7d invocations & errors), and Pages deployment sections.',
        howToGet:
          'Copy the Account ID from the API card on any domain Overview page in the Cloudflare Dashboard, or from the URL segment right after dash.cloudflare.com/.',
        example: 'fedcba9876543210fedcba9876543210',
        docsUrl: 'https://dash.cloudflare.com/',
        docsLabel: 'Cloudflare Dashboard',
        live: false,
      },
      {
        name: 'CLOUDFLARE_PAGES_PROJECTS',
        description:
          'Optional comma-separated list of Cloudflare Pages project names to display (defaults to the 10 most recently deployed projects in the account).',
        howToGet:
          'In the Cloudflare Dashboard, open Workers & Pages and copy the exact project slugs you want to track, separated by commas.',
        example: 'marketing-site,docs',
        live: false,
      },
      {
        name: 'CLOUDFLARE_WEB_ANALYTICS_HOST',
        description:
          'Optional comma-separated hostnames used to filter Cloudflare Web Analytics RUM data (defaults to the hostname of COMPANY_SITE_URL).',
        howToGet:
          'Enter the hostname(s) registered under Web Analytics in your Cloudflare Dashboard, without https:// or paths.',
        example: 'example.com,www.example.com',
        live: false,
      },
    ],
  },
  {
    id: 'alerts',
    label: 'Alerts & daily digest',
    description:
      'Optional proactive webhook alerts (Discord, Slack, ntfy, or generic JSON) and daily morning digest summaries evaluated after each background poll. Leave ALERT_WEBHOOK_URL blank to disable.',
    variables: [
      {
        name: 'ALERT_WEBHOOK_URL',
        description:
          'Webhook endpoint URL used to send proactive alerts and daily digest summaries. Supports Discord, Slack, ntfy, or any generic JSON endpoint. Never logged or echoed back.',
        howToGet:
          'Create an incoming webhook in Discord (Channel Settings → Integrations → Webhooks), Slack (Incoming Webhooks), ntfy (https://ntfy.sh/<your-topic>), or point at your own HTTP endpoint.',
        example: 'https://ntfy.sh/my-dashboard-alerts',
        live: true,
      },
      {
        name: 'ALERT_WEBHOOK_FORMAT',
        description:
          'Payload format for ALERT_WEBHOOK_URL. Defaults to "auto" (detects discord.com, hooks.slack.com, and ntfy.sh); set explicitly to "discord", "slack", "ntfy", or "json" to override.',
        howToGet:
          'Leave blank for automatic detection based on hostname, or enter one of: auto, discord, slack, ntfy, json.',
        example: 'auto',
        live: true,
      },
      {
        name: 'ALERT_COOLDOWN_MINUTES',
        description:
          'Minimum minutes between repeated notifications for the same alert rule (defaults to 360 = 6 hours). Set to 0 to disable cooldown suppression.',
        howToGet:
          'Choose a whole number of minutes (for example, 360 for 6 hours or 1440 for 24 hours).',
        example: '360',
        live: true,
      },
      {
        name: 'ALERT_WAF_SPIKE_MULTIPLIER',
        description:
          'Trigger a Cloudflare WAF spike alert when 24h events reach this multiple of the ~24h-ago baseline (defaults to 3). Set to 0 to disable.',
        howToGet:
          'Enter a positive number such as 3 (3x baseline), or 0 to turn off WAF spike alerts.',
        example: '3',
        live: true,
      },
      {
        name: 'ALERT_WAF_MIN_EVENTS',
        description:
          'Minimum 24h Cloudflare WAF event count required before a spike alert can fire (defaults to 1000). Prevents noisy alerts on low-traffic baselines.',
        howToGet:
          'Enter a whole number matching what you consider a meaningful WAF event volume.',
        example: '1000',
        live: true,
      },
      {
        name: 'ALERT_OPENROUTER_MIN_CREDITS',
        description:
          'Optional OpenRouter account credit balance floor in USD. Fires an alert when remaining credits drop below this value (requires OPENROUTER_MANAGEMENT_KEY).',
        howToGet:
          'Enter a dollar amount such as 10 or 25, or leave blank to disable low-credit alerts.',
        example: '10',
        live: true,
      },
      {
        name: 'ALERT_OPENROUTER_MONTHLY_BUDGET',
        description:
          'Optional OpenRouter month-to-date spend cap in USD. Fires an alert when MTD usage reaches or exceeds this budget.',
        howToGet:
          'Enter a monthly dollar threshold such as 100, or leave blank to disable budget alerts.',
        example: '100',
        live: true,
      },
      {
        name: 'ALERT_SOURCE_FAIL_STREAK',
        description:
          'Consecutive background poll failures for a source before firing an alert (defaults to 3). Set to 0 to disable.',
        howToGet:
          'Enter a positive integer such as 3, or 0 to turn off source failure streak alerts.',
        example: '3',
        live: true,
      },
      {
        name: 'DIGEST_HOUR',
        description:
          'Optional local hour (0–23 in TIMEZONE) when the daily morning digest of yesterday’s metrics should be sent once per day. Leave blank to disable.',
        howToGet:
          'Enter an integer hour from 0 to 23 (for example, 8 for 8:00 AM in your configured TIMEZONE).',
        example: '8',
        live: true,
      },
    ],
  },
  {
    id: 'advanced',
    label: 'Advanced',
    description:
      'Optional overrides for controlling which configured sources are active.',
    variables: [
      {
        name: 'SOURCES_ENABLED',
        description:
          'Optional comma-separated list of source keys to enable explicitly. By default, every source turns on automatically when its credentials and IDs are present. This setting can only narrow the list — naming an unconfigured source will not turn it on.',
        howToGet:
          'Leave blank to auto-enable all configured sources, or enter any subset of: azure, openrouter, searchConsole, ga4, adsense, simpleAnalytics, cloudflare.',
        example: 'cloudflare,ga4,searchConsole',
        live: false,
      },
      {
        name: 'WIDGET_API_TOKEN',
        description:
          'Optional read-only Bearer token that unlocks GET /api/widget/summary for iPhone widgets (e.g. Scriptable) without a Google OAuth browser session. Leave blank to keep the widget endpoint disabled.',
        howToGet:
          'Generate a random 64-character hex token in your terminal with: openssl rand -hex 32 — then paste the same token into scripts/iphone-widget.js in Scriptable.',
        live: true,
      },
      {
        name: 'SNAPSHOT_RETENTION_DAYS',
        description:
          'Number of days to retain raw source snapshots in SQLite (default 14). Set to 0 to disable pruning. Values greater than 0 are clamped to a minimum of 8 days so 7-day pace comparisons always have data. The latest snapshot per source is always preserved.',
        howToGet:
          'Leave blank to keep 14 days of raw snapshots, set a higher number for longer raw history, or set 0 to keep all snapshots indefinitely.',
        example: '14',
        live: true,
      },
    ],
  },
];

/** Flattened list, for lookups and tests. */
export const ENV_VARIABLES = ENV_GROUPS.flatMap((group) =>
  group.variables.map((variable) => ({ ...variable, group: group.id })),
);

/**
 * Report set/not-set for every variable. Values are never read, only presence.
 * A variable set to an empty string counts as "not set" — that is how the
 * .env template represents "leave blank to disable".
 */
export function manifestStatus(env = process.env) {
  return ENV_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    description: group.description,
    variables: group.variables.map((variable) => ({
      name: variable.name,
      description: variable.description,
      howToGet: variable.howToGet,
      ...(variable.example ? { example: variable.example } : {}),
      ...(variable.docsUrl ? { docsUrl: variable.docsUrl, docsLabel: variable.docsLabel } : {}),
      live: variable.live,
      set: Boolean(env[variable.name]),
    })),
  }));
}

/** Names only — used to validate incoming writes. */
export function knownVariableNames() {
  return new Set(ENV_VARIABLES.map((variable) => variable.name));
}
