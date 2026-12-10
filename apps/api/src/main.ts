import { createApp } from './app.js';
import { ConfigError, loadConfig } from './core/config.js';
import { startServer } from './core/http.js';
import { createLogger } from './core/logger.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const logger = createLogger(config);
const api = createApp(config, logger);
// Find the tools before taking traffic, so the first question already has them.
await api.start();
startServer(api.app, { port: config.PORT, logger, onShutdown: () => api.close() });
