import { Worker } from 'bullmq';

import { config } from '../config.js';
import { logger } from '../lib/logger.js';
import { createRedis } from '../lib/redis.js';
import { runJob } from '../server/jobs.js';
import { QUEUES, type JobName } from '../server/queue.js';

/** The BullMQ workers for both queues (used by the worker process and the e2e test). */
export function startWorkers(): Worker[] {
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
  return workers;
}
