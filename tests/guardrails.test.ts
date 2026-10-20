import { and, eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../src/db/client.js';
import { agentSteps, bookings, faqs } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import { checkReply } from '../src/server/agent/guardrails.js';
import { setLlm } from '../src/server/agent/llm/index.js';
import type {
  AgentContext,
  LlmProvider,
  LlmRequest,
  LlmResult,
} from '../src/server/agent/llm/types.js';
import { Caller, captureJobs, createSalon, TZ, type Fixture } from './fixtures.js';
import { resetDb } from './helpers.js';

/** A provider that plays back scripted model outputs, to test what the server enforces. */
class ScriptedLlm implements LlmProvider {
  readonly name = 'openai' as const;
  requests: LlmRequest[] = [];
  constructor(private readonly script: ((req: LlmRequest) => Omit<LlmResult, 'model'>)[]) {}
  async next(req: LlmRequest): Promise<LlmResult> {
    this.requests.push(req);
    const step = this.script.shift();
    if (!step) throw new Error('script exhausted');
    return { model: 'scripted', ...step(req) };
  }
}

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
beforeEach(async () => {
  await resetDb();
  fx = await createSalon();
  jobs = captureJobs();
});
afterEach(() => {
  jobs.stop();
  setLlm(undefined);
});
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

const ctxOf = (over: Partial<AgentContext> = {}): AgentContext => ({
  now: new Date(),
  business: {
    id: 'b',
    name: 'Glow',
    timezone: TZ,
    tone: 'FRIENDLY',
    about: 'We love hair.',
    address: '',
  },
  services: [{ id: 's', name: 'Haircut', durationMin: 45, priceCents: 4500, staff: [] }],
  staff: [],
  faqs: [
    {
      question: 'Cancellation policy?',
      answer: 'Give 24 hours notice. Late cancellations cost $20.',
    },
  ],
  customer: { name: null },
  upcomingBookings: [],
  state: {},
  ...over,
});

describe('reply guardrails (unit)', () => {
  it('allows prices that exist in services or FAQ answers', () => {
    expect(checkReply('A Haircut is $45. Late cancellations cost $20.', ctxOf())).toEqual([]);
  });
  it('flags invented prices in any format', () => {
    expect(checkReply('A tattoo is $120.', ctxOf())).toEqual([
      { rule: 'PRICE_NOT_IN_DATA', detail: '$120' },
    ]);
    expect(checkReply('That will be 99 dollars', ctxOf())[0]!.rule).toBe('PRICE_NOT_IN_DATA');
    expect(checkReply('Only $45.50 today', ctxOf())[0]!.detail).toBe('$45.50');
  });
  it('flags policy statements that are not grounded in business data', () => {
    expect(
      checkReply('We offer full refunds within 30 days, no questions asked.', ctxOf())[0]!.rule,
    ).toBe('POLICY_NOT_IN_DATA');
    expect(checkReply('Parking is free for all clients next door.', ctxOf())[0]!.rule).toBe(
      'POLICY_NOT_IN_DATA',
    );
    expect(
      checkReply('Please give 24 hours notice; late cancellations cost $20.', ctxOf()),
    ).toEqual([]);
  });
});

describe('agent guardrails with a misbehaving model', () => {
  it('never sends an invented price; the draft is logged and replaced', async () => {
    setLlm(
      new ScriptedLlm([
        () => ({ text: 'Sure! A tattoo is $99 and we give 10% student discounts.', toolCalls: [] }),
      ]),
    );
    const caller = new Caller('+15553330001', jobs);
    await caller.missCall();
    const reply = await caller.reply('How much is a tattoo?');
    expect(reply).toBe(
      "I'm not able to confirm that from our information. Would you like someone from Test Salon to call you back?",
    );
    const [guard] = await db()
      .select()
      .from(agentSteps)
      .where(eq(agentSteps.toolName, 'guardrail'));
    expect(guard!.toolResult).toMatchObject({ blocked: true });
    expect(
      (guard!.toolResult as { violations: { rule: string }[] }).violations.map((v) => v.rule),
    ).toEqual(expect.arrayContaining(['PRICE_NOT_IN_DATA', 'POLICY_NOT_IN_DATA']));
  });

  it('a FAQ answer the business wrote passes through', async () => {
    await db()
      .update(faqs)
      .set({ answer: 'Students get 10% off with ID.' })
      .where(and(eq(faqs.businessId, fx.businessId), eq(faqs.question, 'Do you have parking?')));
    setLlm(new ScriptedLlm([() => ({ text: 'Students get 10% off with ID.', toolCalls: [] })]));
    const caller = new Caller('+15553330002', jobs);
    await caller.missCall();
    expect(await caller.reply('student discount?')).toBe('Students get 10% off with ID.');
  });

  it('rejects invalid tool arguments without touching the database', async () => {
    const llm = new ScriptedLlm([
      () => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'create_booking',
            args: { serviceId: 'not-a-uuid', slotStart: 'tomorrow' },
          },
        ],
      }),
      () => ({ text: 'Which time would you like?', toolCalls: [] }),
    ]);
    setLlm(llm);
    const caller = new Caller('+15553330003', jobs);
    await caller.missCall();
    await caller.reply('book me in');
    const tool = llm.requests[1]!.messages.at(-1)!;
    expect(tool.role).toBe('tool');
    expect(JSON.parse((tool as { content: string }).content)).toMatchObject({
      error: 'INVALID_ARGUMENTS',
    });
    expect(await db().select().from(bookings)).toHaveLength(0);
  });

  it('unknown tools and booking ids of other callers are refused', async () => {
    const llm = new ScriptedLlm([
      () => ({
        text: '',
        toolCalls: [
          { id: 'c1', name: 'drop_tables', args: {} },
          {
            id: 'c2',
            name: 'cancel_booking',
            args: { bookingId: '00000000-0000-4000-8000-000000000000' },
          },
        ],
      }),
      () => ({ text: 'Done.', toolCalls: [] }),
    ]);
    setLlm(llm);
    const caller = new Caller('+15553330004', jobs);
    await caller.missCall();
    await caller.reply('cancel everything');
    const results = llm.requests[1]!.messages.filter((m) => m.role === 'tool').map((m) =>
      JSON.parse((m as { content: string }).content),
    );
    expect(results.map((r) => r.error)).toEqual(['UNKNOWN_TOOL', 'UNKNOWN_BOOKING']);
  });

  it('cannot book without the caller confirming in a later message', async () => {
    const slot = DateTime.now()
      .setZone(TZ)
      .plus({ days: 2 })
      .set({ hour: 10, minute: 0, second: 0, millisecond: 0 })
      .toUTC()
      .toISO()!;
    const args = {
      serviceId: fx.services.haircut,
      staffId: fx.staff.mia,
      slotStart: slot,
      customerName: 'Pat',
    };
    // The model tries to book twice in one turn (skipping the confirmation question).
    const llm = new ScriptedLlm([
      () => ({ text: '', toolCalls: [{ id: 'a', name: 'create_booking', args }] }),
      () => ({ text: '', toolCalls: [{ id: 'b', name: 'create_booking', args }] }),
      () => ({ text: 'Booked!', toolCalls: [] }),
      // Next turn, after the caller says yes:
      () => ({ text: '', toolCalls: [{ id: 'c', name: 'create_booking', args }] }),
      () => ({ text: 'You are booked.', toolCalls: [] }),
    ]);
    setLlm(llm);
    const caller = new Caller('+15553330005', jobs);
    await caller.missCall();
    await caller.reply('book a haircut');
    const second = llm.requests[2]!.messages.at(-1) as { content: string };
    expect(JSON.parse(second.content).status).toBe('NEEDS_CONFIRMATION');
    expect(await db().select().from(bookings)).toHaveLength(0);

    await caller.reply('yes');
    const third = llm.requests[4]!.messages.at(-1) as { content: string };
    expect(JSON.parse(third.content).status).toBe('BOOKED');
    expect(await db().select().from(bookings)).toHaveLength(1);
  });

  it('a provider error hands the conversation to staff with a polite message', async () => {
    setLlm({
      name: 'anthropic',
      next: async () => {
        throw new Error('upstream 529');
      },
    });
    const caller = new Caller('+15553330006', jobs);
    await caller.missCall();
    expect(await caller.reply('hello')).toContain("I've let the team know");
    expect((await caller.conversation()).status).toBe('NEEDS_HUMAN');
  });
});
