import { randomUUID } from 'node:crypto';

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';

import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import type { AppEnv } from './auth.js';
import { HttpError } from './http.js';
import { authRoutes } from './routes/auth.js';
import { healthRoutes } from './routes/health.js';

export function createApp() {
  const app = new Hono<AppEnv>();
  const origins = config()
    .CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use('*', async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    c.set('requestId', requestId);
    c.header('x-request-id', requestId);
    const started = performance.now();
    await next();
    // Paths only (no query strings): simulator queries carry phone numbers.
    logger.info(
      {
        requestId,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - started),
      },
      'request',
    );
  });
  app.use('*', secureHeaders());
  app.use('/api/*', cors({ origin: origins, credentials: false, exposeHeaders: ['x-request-id'] }));

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        { error: { code: err.code, message: err.message, details: err.details } },
        err.status,
      );
    }
    logger.error({ err, requestId: c.get('requestId'), path: c.req.path }, 'unhandled error');
    return c.json({ error: { code: 'INTERNAL', message: 'Something went wrong' } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404));

  app.route('/api', healthRoutes);
  app.route('/api/auth', authRoutes);
  return app;
}

export type App = ReturnType<typeof createApp>;
