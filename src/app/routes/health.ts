import { sql } from 'drizzle-orm';
import { Hono } from 'hono';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { redis } from '../../lib/redis.js';

export const healthRoutes = new Hono()
  .get('/health', (c) => c.json({ status: 'ok' }))
  .get('/ready', async (c) => {
    const [database, cache] = await Promise.all([
      db()
        .execute(sql`select 1`)
        .then(() => 'up' as const)
        .catch(() => 'down' as const),
      redis()
        .ping()
        .then(() => 'up' as const)
        .catch(() => 'down' as const),
    ]);
    const cfg = config();
    const ok = database === 'up' && cache === 'up';
    return c.json(
      {
        status: ok ? 'ok' : 'degraded',
        database,
        redis: cache,
        providers: {
          telephony: cfg.TELEPHONY_PROVIDER,
          llm: cfg.LLM_PROVIDER,
          calendar: cfg.CALENDAR_PROVIDER,
          email: cfg.EMAIL_PROVIDER,
        },
        simulator: cfg.simulatorEnabled,
      },
      ok ? 200 : 503,
    );
  });
