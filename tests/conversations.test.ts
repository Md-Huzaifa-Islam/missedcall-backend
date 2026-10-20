import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../src/db/client.js';
import { calls, conversations, messages } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import {
  handBack,
  handleInboundSms,
  handleMissedCall,
  sendMessage,
  takeOver,
} from '../src/server/conversations.js';
import { runJob } from '../src/server/jobs.js';
import { Caller, captureJobs, createSalon, BUSINESS_NUMBER, type Fixture } from './fixtures.js';
import { resetDb } from './helpers.js';

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
beforeEach(async () => {
  await resetDb();
  fx = await createSalon();
  jobs = captureJobs();
});
afterEach(() => jobs.stop());
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

describe('missed-call trigger', () => {
  it('creates a call + conversation and sends the greeting well within 10 s', async () => {
    const caller = new Caller('+15556660001', jobs);
    const r = await caller.missCall();
    expect(r.kind).toBe('created');
    const [call] = await db().select().from(calls);
    expect(call!.firstResponseMs).not.toBeNull();
    expect(call!.firstResponseMs!).toBeLessThan(10_000);
    expect(await caller.outbound()).toEqual([
      "Hi! Sorry we missed your call at Test Salon. I'm the virtual assistant. How can I help?",
    ]);
    // One follow-up nudge is scheduled, keyed per conversation.
    expect(jobs.delayed().map((j) => [j.name, j.opts.delayMs])).toEqual([
      ['follow-up', 30 * 60_000],
    ]);
  });

  it('ignores answered calls and unknown business numbers', async () => {
    expect(
      await handleMissedCall({
        businessNumber: BUSINESS_NUMBER,
        callerNumber: '+15556660002',
        callSid: 'CA1',
        status: 'completed',
      }),
    ).toEqual({ kind: 'ignored', reason: 'not-missed' });
    expect(
      await handleMissedCall({
        businessNumber: '+15559999999',
        callerNumber: '+15556660002',
        callSid: 'CA2',
        status: 'busy',
      }),
    ).toEqual({ kind: 'ignored', reason: 'unknown-number' });
  });

  it('is idempotent on the call SID', async () => {
    const input = {
      businessNumber: BUSINESS_NUMBER,
      callerNumber: '+15556660003',
      callSid: 'CAdup',
      status: 'no-answer',
    };
    expect((await handleMissedCall(input)).kind).toBe('created');
    expect((await handleMissedCall(input)).kind).toBe('duplicate');
    expect(await db().select().from(calls)).toHaveLength(1);
  });

  it('a second call within 30 minutes reuses the open conversation without a second greeting', async () => {
    const caller = new Caller('+15556660004', jobs);
    await caller.missCall();
    const again = await caller.missCall();
    expect(again.kind).toBe('reused');
    expect(await db().select().from(conversations)).toHaveLength(1);
    expect(await caller.outbound()).toHaveLength(1);
    expect(await db().select().from(calls)).toHaveLength(2);
  });

  it('after 30 quiet minutes a new call starts a new conversation', async () => {
    const caller = new Caller('+15556660005', jobs);
    await caller.missCall();
    await db()
      .update(conversations)
      .set({ lastMessageAt: new Date(Date.now() - 31 * 60_000) });
    expect((await caller.missCall()).kind).toBe('created');
    expect(await db().select().from(conversations)).toHaveLength(2);
  });
});

describe('inbound SMS', () => {
  it('is idempotent on the provider message SID', async () => {
    const msg = { to: BUSINESS_NUMBER, from: '+15556660010', body: 'hello', sid: 'SMsame' };
    expect((await handleInboundSms(msg)).kind).toBe('queued');
    expect((await handleInboundSms(msg)).kind).toBe('duplicate');
    expect(await db().select().from(messages).where(eq(messages.direction, 'IN'))).toHaveLength(1);
    expect(jobs.all.filter((j) => j.name === 'agent-reply')).toHaveLength(1);
  });

  it('a text without a prior call opens a conversation and gets an AI answer', async () => {
    const caller = new Caller('+15556660011', jobs);
    expect(await caller.reply('Do you have parking?')).toBe(
      'Yes, free parking is behind the building.',
    );
  });

  it('a system text after the customer message does not suppress the AI answer', async () => {
    const caller = new Caller('+15556660012', jobs);
    await caller.missCall();
    const r = await handleInboundSms({
      to: BUSINESS_NUMBER,
      from: caller.phone,
      body: 'Do you have parking?',
      sid: 'SMsys',
    });
    if (r.kind !== 'queued') throw new Error(r.kind);
    await sendMessage(r.conversationId, 'Reminder: see you tomorrow', 'SYSTEM');
    await jobs.drain();
    expect((await caller.outbound()).at(-1)).toBe('Yes, free parking is behind the building.');
  });

  it('two quick messages are answered once (the agent reads both)', async () => {
    const caller = new Caller('+15556660013', jobs);
    await caller.missCall();
    await handleInboundSms({ to: BUSINESS_NUMBER, from: caller.phone, body: 'hi', sid: 'SMa' });
    await handleInboundSms({
      to: BUSINESS_NUMBER,
      from: caller.phone,
      body: 'Do you have parking?',
      sid: 'SMb',
    });
    await jobs.drain();
    const out = await caller.outbound();
    expect(out.slice(1)).toEqual(['Yes, free parking is behind the building.']);
  });
});

describe('follow-up nudge', () => {
  it('is sent once when the caller never replied, and skipped otherwise', async () => {
    const quiet = new Caller('+15556660020', jobs);
    await quiet.missCall();
    const job = jobs.delayed().find((j) => j.name === 'follow-up')!;
    await runJob('follow-up', job.data);
    expect((await quiet.outbound()).at(-1)).toMatch(/^Just checking in from Test Salon/);

    const chatty = new Caller('+15556660021', jobs);
    await chatty.missCall();
    await chatty.reply('Do you have parking?');
    const job2 = jobs
      .delayed()
      .filter((j) => j.name === 'follow-up')
      .at(-1)!;
    const before = (await chatty.outbound()).length;
    await runJob('follow-up', job2.data);
    expect((await chatty.outbound()).length).toBe(before);
  });
});

describe('human takeover', () => {
  it('pauses the AI; owner replies go out; hand-back resumes the AI', async () => {
    const caller = new Caller('+15556660030', jobs);
    await caller.missCall();
    const conv = await caller.conversation();
    expect((await takeOver(conv.id, fx.businessId))!.mode).toBe('HUMAN');

    const { result, replies } = await caller.say('Do you have parking?');
    expect(result.kind).toBe('human');
    expect(replies).toEqual([]);
    await sendMessage(conv.id, 'Hi, this is Mia. Yes, behind the building!', 'HUMAN');
    expect((await caller.outbound()).at(-1)).toBe('Hi, this is Mia. Yes, behind the building!');

    expect((await handBack(conv.id, fx.businessId))!.mode).toBe('AI');
    expect(await caller.reply('Do you have parking?')).toBe(
      'Yes, free parking is behind the building.',
    );
  });

  it('takeover is scoped to the business', async () => {
    const caller = new Caller('+15556660031', jobs);
    await caller.missCall();
    const conv = await caller.conversation();
    expect(await takeOver(conv.id, '00000000-0000-4000-8000-000000000000')).toBeNull();
  });
});
