import 'dotenv/config';
import { createApp } from './src/app.js';
import { loadConfig } from './src/lib/config.js';
import { runMigrations } from './src/lib/db.js';
import { startSourcePoller } from './src/lib/poller.js';

runMigrations();

const config = loadConfig();
const port = Number(process.env.PORT || 8080);
let poller = null;
const app = createApp({
  config,
  getPollerStatus: () => (poller ? poller.getStatus() : null),
});

const server = app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[company-dashboard] listening on http://0.0.0.0:${port}`);
});

poller = startSourcePoller(config);
if (poller.intervalMs > 0) {
  // eslint-disable-next-line no-console
  console.log(`[company-dashboard] background poller enabled (every ${Math.round(poller.intervalMs / 60000)}m)`);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    poller.stop();
    server.close();
  });
}