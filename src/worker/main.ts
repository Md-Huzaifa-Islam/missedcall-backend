import { Worker } from 'bullmq';

import { config } from '../config.js';
import { closeDb } from '../db/client.js';
import { logger } from '../lib/logger.js';
import { closeRedis, createRedis, redis } from '../lib/redis.js';
import { runJob } from '../server/jobs.js';
import { closeQueues, queue, QUEUES, type JobName } from '../server/queue.js';
import { HEARTBEAT_TTL_S, heartbeatKey } from './heartbeat.js';

async function main() {
  const cfg = config();
  const make = (name: string, concurrency: number) =>
    new Worker(name, (job) => runJob(job.name as JobName, job.data), {
      connection: createRedis(),
      prefix: cfg.QUEUE_PREFIX,
      concurrency,
    });
  const workers = [make(QUEUES.realtime, 10), make(QUEUES.scheduled, 5)];
  for (const w of workers) {
    w.on('failed', (job, err) =>
      logger.warn(
        {
          queue: w.name,
          job: job?.name,
          id: job?.id,
          attempts: job?.attemptsMade,
          err: err.message,
        },
        'job failed',
      ),
    );
  }

  // The daily summary tick: every 5 minutes, each business whose local time passed the
  // summary hour gets today's summary once (unique per business + local date).
  await queue('scheduled').upsertJobScheduler(
    'summary-tick',
    { every: 5 * 60_000 },
    { name: 'summary-tick', data: {}, opts: { removeOnComplete: true, removeOnFail: 50 } },
  );

  const beat = () => redis().set(heartbeatKey(), String(Date.now()), 'EX', HEARTBEAT_TTL_S);
  await beat();
  const timer = setInterval(() => void beat().catch(() => undefined), 10_000);
  logger.info({ queues: workers.map((w) => w.name) }, 'worker started');

  const shutdown = async () => {
    clearInterval(timer);
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([closeQueues(), closeRedis(), closeDb()]);
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
