# Company Dashboard

A self-hosted, single-pane dashboard for your site's **traffic, search performance, ad revenue, AI spend, and Cloudflare edge telemetry**.

Built to be **configured, not forked** — company name, branding, accent color, and every integration come from one `.env` file. Pull the Docker image, drop in the credentials for the services you use, and run.

![Company Dashboard overview (light theme)](docs/screenshots/dashboard-light.png)

## Why use it

- **Today vs. Yesterday at a glance** — Headline progress rings compare today's visitors, page views, search clicks, and ad revenue against yesterday, plus a month-to-date net summary (`Ad revenue − AI spend`).
- **Modular by default** — Every integration is optional. Configure only what you use; unconfigured sources stay hidden, and one failing upstream API never blanks the page.
- **Fast, honest numbers** — Backed by a local SQLite snapshot cache with 10-minute auto-refresh, on-demand refresh, period toggles (`Today` / `Yesterday` / `28d`–`30d`), and `TIMEZONE`-aware daily windows.
- **Private & self-hosted** — Runs behind Google OAuth (`ADMIN_EMAILS` allowlist). Billing figures and Search Console query rows never leave your host.
- **Light & dark Material 3 themes** — Adapts to your brand's `COMPANY_THEME_ACCENT` color.

![Company Dashboard overview (dark theme)](docs/screenshots/dashboard-dark.png)

## Supported sources

| Category | Source | Required env vars |
|---|---|---|
| **Site traffic** | Google Analytics 4 | `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`, `GA4_PROPERTY_ID` |
| **Site traffic** | Simple Analytics | `SIMPLE_ANALYTICS_API_KEY`, `SIMPLE_ANALYTICS_SITE` |
| **Search** | Google Search Console | `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`, `GSC_SITE_URL` |
| **Ad revenue** | Google AdSense | `ADSENSE_REFRESH_TOKEN`, `ADSENSE_ACCOUNT_ID` |
| **AI spend** | Azure (Foundry / Cost Management) | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_SUBSCRIPTION_ID`, `AZURE_RESOURCE_IDS` |
| **AI spend** | OpenRouter | `OPENROUTER_API_KEY` (`OPENROUTER_MANAGEMENT_KEY` optional) |
| **Edge & infra** | Cloudflare (Traffic, Web Analytics, WAF, Workers & Pages) | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ZONE_ID` and/or `CLOUDFLARE_ACCOUNT_ID` |

## Quick start (Docker)

```sh
# 1. Download the env template and configure your branding, login, and sources
curl -fsSLO https://raw.githubusercontent.com/joescars/company-dashboard/main/.env.example
cp .env.example .env
$EDITOR .env
chmod 600 .env

# 2. Start the container
docker run -d --name company-dashboard \
  --env-file .env \
  -p 8080:8080 \
  -v company-dashboard-data:/app/data \
  --restart unless-stopped \
  ghcr.io/joescars/company-dashboard:latest
```

Open **http://localhost:8080** and sign in with an email listed in `ADMIN_EMAILS`.

### Docker Compose

```yaml
services:
  dashboard:
    image: ghcr.io/joescars/company-dashboard:latest
    env_file: .env
    ports: ["8080:8080"]
    volumes: ["dashboard-data:/app/data"]
    restart: unless-stopped

volumes:
  dashboard-data:
```

## Configuration & built-in setup guides

All settings live in environment variables (documented in [`.env.example`](.env.example) and the step-by-step **[Credentials Guide](docs/CREDENTIALS.md)**):

- **Minimum to boot & sign in:** `COMPANY_NAME`, `SESSION_SECRET` (`openssl rand -hex 32`), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, and `ADMIN_EMAILS`.
- **Optional branding & timezone:** `COMPANY_SITE_URL`, `COMPANY_LOGO_URL`, `COMPANY_THEME_ACCENT`, and `TIMEZONE` (e.g. `America/New_York`).
- **Write-only Environment page (`/admin`):** Inspect which variables are configured and follow inline setup guides — with direct console links and format examples — without ever exposing existing secret values.

![Built-in Environment configuration page with inline setup guides](docs/screenshots/environment.png)

## Proactive alerts & daily digest

Set `ALERT_WEBHOOK_URL` to receive proactive notifications over Discord, Slack, ntfy, or any generic JSON webhook (auto-detected from hostname, or overridden with `ALERT_WEBHOOK_FORMAT`):

- **Threshold & health alerts** — Cloudflare WAF spikes (`ALERT_WAF_SPIKE_MULTIPLIER`, `ALERT_WAF_MIN_EVENTS`), OpenRouter low credits (`ALERT_OPENROUTER_MIN_CREDITS`) and monthly budget (`ALERT_OPENROUTER_MONTHLY_BUDGET`), AdSense health alerts, and consecutive source poll failures (`ALERT_SOURCE_FAIL_STREAK`), with per-rule cooldowns (`ALERT_COOLDOWN_MINUTES`, default `360`).
- **Daily morning digest** — Set `DIGEST_HOUR` (`0`–`23` in `TIMEZONE`) to receive one daily summary of yesterday’s Visitors, Page views, Search clicks, Ad revenue, Net MTD, and Cloudflare WAF blocks.
- **Test button** — Once `ALERT_WEBHOOK_URL` is configured, `/admin` shows a **Send test alert** button in the Alerts & daily digest section.

## iPhone widget (Scriptable)

You can display the dashboard's top headline stats (Visitors, Page views, Search clicks, Ad revenue, AI spend, pace vs. yesterday, and Net MTD) on your iPhone Home Screen using the free **Scriptable** app — without disabling Google OAuth on the dashboard.

1. **Generate a read-only widget token** and add it to `.env` (or set `WIDGET_API_TOKEN` in `/admin`):
   ```sh
   openssl rand -hex 32
   ```
   ```env
   WIDGET_API_TOKEN=<generated-token>
   ```
   `GET /api/widget/summary` is disabled (`503`) unless `WIDGET_API_TOKEN` is set, only reads from the local SQLite cache, and cannot access `/api/sources` or `/api/admin`.
2. **Install [Scriptable](https://scriptable.app)** on your iPhone, create a new script, and paste [`scripts/iphone-widget.js`](scripts/iphone-widget.js).
3. **Configure the script** by setting `DASHBOARD_URL` and `WIDGET_TOKEN` at the top of the file (or pass `https://your-dashboard|your-token` via the iOS Widget Parameter).
4. **Add a Scriptable widget** (Small, Medium, or Large) to your Home Screen, long-press → **Edit Widget**, and select the script.

## Development

Contributors can run and test locally; see [CONTRIBUTING.md](CONTRIBUTING.md). Multi-arch (`linux/amd64` + `linux/arm64`) images are built and published automatically to GHCR on release tags.

## License

MIT — see [LICENSE](LICENSE).
