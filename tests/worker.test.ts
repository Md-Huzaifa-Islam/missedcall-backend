import type { Worker } from 'bullmq';
import { DateTime } from 'luxon';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../src/db/client.js';
import { calls, dailySummaries, devEmails } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import { handleInboundSms, handleMissedCall } from '../src/server/conversations.js';
import { closeQueues } from '../src/server/queue.js';
import { runSummaryTick } from '../src/server/reports.js';
import { startWorkers } from '../src/worker/workers.js';
import { BUSINESS_NUMBER, Caller, createSalon, TZ } from './fixtures.js';
import { resetDb } from './helpers.js';

async function waitFor<T>(
  fn: () => Promise<T | undefined | null | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('through real BullMQ queues and workers', () => {
  let workers: Worker[];
  beforeAll(() => {
    workers = startWorkers();
  });
  beforeEach(async () => {
    await resetDb();
    await createSalon();
  });
  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await closeQueues();
    await closeDb();
    await closeRedis();
  });

  it('missed call → greeting SMS within 10 s → text → agent reply', async () => {
    const started = Date.now();
    await handleMissedCall({
      businessNumber: BUSINESS_NUMBER,
      callerNumber: '+15559990001',
      callSid: 'CAe2e',
      status: 'no-answer',
    });
    // Only used to read the thread; jobs really go through Redis here.
    const caller = new Caller('+15559990001', { drain: async () => undefined } as never);
    const [greeting] = await waitFor(async () => {
      const out = await caller.outbound();
      return out.length ? out : null;
    });
    expect(greeting).toContain('Sorry we missed your call');
    expect(Date.now() - started).toBeLessThan(10_000);
    const [call] = await db().select().from(calls);
    expect(call!.firstResponseMs).toBeLessThan(10_000);

    await handleInboundSms({
      to: BUSINESS_NUMBER,
      from: '+15559990001',
      body: 'Do you have parking?',
      sid: 'SMe2e',
    });
    const reply = await waitFor(async () => {
      const out = await caller.outbound();
      return out.length > 1 ? out[1] : null;
    });
    expect(reply).toBe('Yes, free parking is behind the building.');
  });
});

describe('daily summary tick', () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await closeDb();
    await closeRedis();
  });

  it('sends once per business-local day, only after 7 PM local', async () => {
    await createSalon();
    const local = (h: number) => DateTime.now().setZone(TZ).set({ hour: h, minute: 5 }).toJSDate();
    expect(await runSummaryTick(local(18))).toBe(0);
    expect(await runSummaryTick(local(19))).toBe(1);
    expect(await runSummaryTick(local(20))).toBe(0);
    // Concurrent ticks (several workers) still produce one summary.
    await db().delete(dailySummaries);
    const results = await Promise.all([
      runSummaryTick(local(21)),
      runSummaryTick(local(21)),
      runSummaryTick(local(21)),
    ]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await db().select().from(dailySummaries)).toHaveLength(1);
    const emails = await db().select().from(devEmails);
    expect(emails.filter((e) => e.tag === 'daily-summary')).toHaveLength(2);
  });
});
