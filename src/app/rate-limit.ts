import { createMiddleware } from 'hono/factory';

import { redis } from '../lib/redis.js';
import { HttpError } from './http.js';

/** Fixed-window limiter in Redis, so it holds across API replicas. */
export function rateLimit(name: string, perMinute: () => number) {
  return createMiddleware(async (c, next) => {
    const ip =
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
      c.req.header('x-real-ip') ??
      'local';
    const key = `rl:${name}:${ip}:${Math.floor(Date.now() / 60_000)}`;
    const count = await redis().incr(key);
    if (count === 1) await redis().expire(key, 70);
    if (count > perMinute()) {
      c.header('Retry-After', '60');
      throw new HttpError(429, 'RATE_LIMITED', 'Too many requests, try again in a minute');
    }
    await next();
  });
}
