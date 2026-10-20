import { serve } from '@hono/node-server';

import { config } from '../config.js';
import { closeDb } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { logger } from '../lib/logger.js';
import { closeRedis } from '../lib/redis.js';
import { closeQueues } from '../server/queue.js';
import { createApp } from './app.js';

async function main() {
  const cfg = config();
  if (process.env.RUN_MIGRATIONS !== 'false') {
    logger.info('applying database migrations');
    await runMigrations();
  }
  const server = serve({ fetch: createApp().fetch, port: cfg.PORT, hostname: '0.0.0.0' }, (info) =>
    logger.info(
      {
        port: info.port,
        telephony: cfg.TELEPHONY_PROVIDER,
        llm: cfg.LLM_PROVIDER,
        simulator: cfg.simulatorEnabled,
      },
      'api listening',
    ),
  );
  const shutdown = async () => {
    logger.info('shutting down');
    server.close();
    await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
});
