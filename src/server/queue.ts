import { Queue, type JobsOptions } from 'bullmq';

import { config } from '../config.js';
import { createRedis } from '../lib/redis.js';

/**
 * Two queues so time-critical work (greeting SMS, agent replies) never waits behind
 * scheduled work (follow-ups, reminders, notifications, the daily summary tick).
 */
export const QUEUES = { realtime: 'realtime', scheduled: 'scheduled' } as const;
export type QueueName = keyof typeof QUEUES;

export interface JobPayloads {
  greeting: { callId: string };
  'agent-reply': { conversationId: string; messageId: string };
  'follow-up': { conversationId: string; afterMessageId: string };
  reminder: { bookingId: string; startsAt: string };
  'notify-booking': {
    bookingId: string;
    event: 'created' | 'rescheduled' | 'cancelled';
    by: 'agent' | 'staff';
  };
  'calendar-sync': { bookingId: string; event: 'created' | 'rescheduled' | 'cancelled' };
  'notify-handoff': { conversationId: string; reason: string };
  'summary-tick': Record<string, never>;
}
export type JobName = keyof JobPayloads;

export const JOB_QUEUE: Record<JobName, QueueName> = {
  greeting: 'realtime',
  'agent-reply': 'realtime',
  'follow-up': 'scheduled',
  reminder: 'scheduled',
  'notify-booking': 'scheduled',
  'calendar-sync': 'scheduled',
  'notify-handoff': 'scheduled',
  'summary-tick': 'scheduled',
};

const DEFAULT_OPTS: JobsOptions = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 2_000 },
  removeOnComplete: { age: 24 * 3600, count: 2_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
};

export interface EnqueueOptions {
  /** Deduplicates: BullMQ ignores a job whose id already exists. */
  jobId?: string;
  delayMs?: number;
}

type Sink = (name: JobName, data: unknown, opts: EnqueueOptions) => Promise<void> | void;
let sink: Sink | undefined;

/** Tests capture jobs instead of sending them to Redis. */
export function setJobSink(fn: Sink | undefined): void {
  sink = fn;
}

const queues = new Map<QueueName, Queue>();

export function queue(name: QueueName): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(QUEUES[name], { connection: createRedis(), prefix: config().QUEUE_PREFIX });
    queues.set(name, q);
  }
  return q;
}

export async function enqueue<N extends JobName>(
  name: N,
  data: JobPayloads[N],
  opts: EnqueueOptions = {},
) {
  if (sink) return void (await sink(name, data, opts));
  await queue(JOB_QUEUE[name]).add(name, data, {
    ...DEFAULT_OPTS,
    jobId: opts.jobId,
    delay: opts.delayMs && opts.delayMs > 0 ? Math.round(opts.delayMs) : undefined,
  });
}

/** Removes a delayed job (e.g. a reminder for a cancelled booking). Missing jobs are fine. */
export async function cancelJob(name: JobName, jobId: string): Promise<void> {
  if (sink) return;
  const job = await queue(JOB_QUEUE[name]).getJob(jobId);
  await job?.remove().catch(() => undefined);
}

export async function closeQueues(): Promise<void> {
  const all = [...queues.values()];
  queues.clear();
  await Promise.allSettled(all.map((q) => q.close()));
}
