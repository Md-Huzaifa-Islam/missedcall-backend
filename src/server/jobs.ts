import { logger } from '../lib/logger.js';
import type { JobName, JobPayloads } from './queue.js';

type Handlers = { [N in JobName]: (data: JobPayloads[N]) => Promise<void> };

// Handlers are registered as features land; unknown jobs fail loudly.
const handlers: Partial<Handlers> = {
  'summary-tick': async () => undefined,
};

export async function runJob<N extends JobName>(name: N, data: JobPayloads[N]): Promise<void> {
  const handler = handlers[name] as ((d: JobPayloads[N]) => Promise<void>) | undefined;
  if (!handler) throw new Error(`No handler for job ${name}`);
  const started = performance.now();
  await handler(data);
  logger.debug({ job: name, ms: Math.round(performance.now() - started) }, 'job done');
}
