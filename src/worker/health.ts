import { Redis } from 'ioredis';

import { heartbeatKey } from './heartbeat.js';

// Docker healthcheck: the worker is healthy while its heartbeat key is fresh.
const client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', { lazyConnect: true });
client
  .connect()
  .then(() => client.exists(heartbeatKey()))
  .then((n) => process.exit(n === 1 ? 0 : 1))
  .catch(() => process.exit(1));
