import { and, asc, eq } from 'drizzle-orm';

import { hashPassword } from '../src/app/auth.js';
import { db } from '../src/db/client.js';
import {
  agentSteps,
  businesses,
  conversations,
  customers,
  devMessages,
  faqs,
  messages,
  openingHours,
  services,
  serviceStaff,
  staff,
  staffHours,
  users,
} from '../src/db/schema.js';
import { runJob } from '../src/server/jobs.js';
import { handleInboundSms, handleMissedCall } from '../src/server/conversations.js';
import { setJobSink, type EnqueueOptions, type JobName } from '../src/server/queue.js';
import { mockSid } from '../src/lib/ids.js';

export const TZ = 'America/New_York';
export const BUSINESS_NUMBER = '+15550001111';

export interface Fixture {
  businessId: string;
  ownerId: string;
  ownerEmail: string;
  staff: { mia: string; leo: string };
  services: { haircut: string; beard: string; color: string };
}

/** A salon open 09:00–17:00 every day, so "tomorrow" is always bookable in tests. */
export async function createSalon(
  opts: { number?: string; name?: string; email?: string } = {},
): Promise<Fixture> {
  const ownerEmail = opts.email ?? `owner-${Math.random().toString(36).slice(2, 8)}@test.dev`;
  const [owner] = await db()
    .insert(users)
    .values({ email: ownerEmail, name: 'Owner', passwordHash: await hashPassword('Secret123!') })
    .returning();
  const [b] = await db()
    .insert(businesses)
    .values({
      name: opts.name ?? 'Test Salon',
      type: 'SALON',
      timezone: TZ,
      phoneNumber: opts.number ?? BUSINESS_NUMBER,
      address: '1 Main St',
      greetingTemplate:
        "Hi! Sorry we missed your call at {business}. I'm the virtual assistant. How can I help?",
      about: 'Friendly neighbourhood salon.',
      ownerUserId: owner!.id,
      onboardedAt: new Date(),
    })
    .returning();
  await db().update(users).set({ businessId: b!.id }).where(eq(users.id, owner!.id));
  await db()
    .insert(openingHours)
    .values(
      [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        businessId: b!.id,
        weekday,
        open: '09:00',
        close: '17:00',
      })),
    );
  const [mia, leo] = await db()
    .insert(staff)
    .values([
      { businessId: b!.id, name: 'Mia' },
      { businessId: b!.id, name: 'Leo' },
    ])
    .returning();
  for (const s of [mia!, leo!]) {
    await db()
      .insert(staffHours)
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          staffId: s.id,
          weekday,
          start: '09:00',
          end: '17:00',
        })),
      );
  }
  const [haircut, beard, color] = await db()
    .insert(services)
    .values([
      { businessId: b!.id, name: 'Haircut', durationMin: 45, priceCents: 4500, bufferMin: 15 },
      { businessId: b!.id, name: 'Beard Trim', durationMin: 30, priceCents: 2000, bufferMin: 0 },
      { businessId: b!.id, name: 'Color', durationMin: 90, priceCents: 9000, bufferMin: 15 },
    ])
    .returning();
  await db()
    .insert(serviceStaff)
    .values([
      { serviceId: haircut!.id, staffId: mia!.id },
      { serviceId: haircut!.id, staffId: leo!.id },
      { serviceId: beard!.id, staffId: mia!.id },
      { serviceId: color!.id, staffId: leo!.id },
    ]);
  await db()
    .insert(faqs)
    .values([
      {
        businessId: b!.id,
        question: 'Do you have parking?',
        answer: 'Yes, free parking is behind the building.',
      },
      {
        businessId: b!.id,
        question: 'What is your cancellation policy?',
        answer: 'Please give us 24 hours notice to cancel. Late cancellations are charged $20.',
      },
    ]);
  return {
    businessId: b!.id,
    ownerId: owner!.id,
    ownerEmail,
    staff: { mia: mia!.id, leo: leo!.id },
    services: { haircut: haircut!.id, beard: beard!.id, color: color!.id },
  };
}

export interface CapturedJob {
  name: JobName;
  data: any;
  opts: EnqueueOptions;
}

/**
 * Captures enqueued jobs. Immediate jobs (no delay) can be drained in order; delayed ones
 * (reminders, follow-ups) are kept for assertions.
 */
export function captureJobs() {
  const queue: CapturedJob[] = [];
  const all: CapturedJob[] = [];
  setJobSink((name, data, opts) => {
    const job = { name, data, opts };
    all.push(job);
    if (!opts.delayMs) queue.push(job);
  });
  return {
    all,
    delayed: () => all.filter((j) => j.opts.delayMs),
    async drain() {
      while (queue.length) {
        const job = queue.shift()!;
        await runJob(job.name, job.data);
      }
    },
    stop: () => setJobSink(undefined),
  };
}

/** A fake caller driving the real pipeline (same functions as the Twilio webhooks). */
export class Caller {
  constructor(
    readonly phone: string,
    private readonly jobs: ReturnType<typeof captureJobs>,
    readonly businessNumber = BUSINESS_NUMBER,
  ) {}

  async missCall() {
    const r = await handleMissedCall({
      businessNumber: this.businessNumber,
      callerNumber: this.phone,
      callSid: mockSid('CA'),
      status: 'no-answer',
    });
    await this.jobs.drain();
    return r;
  }

  /** Sends a text and returns the replies it produced. */
  async say(
    body: string,
  ): Promise<{ result: Awaited<ReturnType<typeof handleInboundSms>>; replies: string[] }> {
    const before = await this.outbound();
    const result = await handleInboundSms({
      to: this.businessNumber,
      from: this.phone,
      body,
      sid: mockSid('SM'),
    });
    await this.jobs.drain();
    const after = await this.outbound();
    return { result, replies: after.slice(before.length) };
  }

  async reply(body: string): Promise<string> {
    const { replies } = await this.say(body);
    if (replies.length !== 1)
      throw new Error(`expected one reply to "${body}", got ${JSON.stringify(replies)}`);
    return replies[0]!;
  }

  /** Every SMS the business sent to this caller, oldest first. */
  async outbound(): Promise<string[]> {
    const rows = await db()
      .select({ body: devMessages.body })
      .from(devMessages)
      .where(
        and(eq(devMessages.toNumber, this.phone), eq(devMessages.fromNumber, this.businessNumber)),
      )
      .orderBy(asc(devMessages.createdAt));
    return rows.map((r) => r.body);
  }

  async conversation() {
    const [row] = await db()
      .select({ c: conversations })
      .from(conversations)
      .innerJoin(customers, eq(customers.id, conversations.customerId))
      .where(eq(customers.phone, this.phone))
      .orderBy(asc(conversations.createdAt));
    return row!.c;
  }

  async customer() {
    const [c] = await db().select().from(customers).where(eq(customers.phone, this.phone));
    return c!;
  }

  /** Tool names called while answering the most recent customer message. */
  async lastTools(): Promise<string[]> {
    const conv = await this.conversation();
    const [last] = await db()
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.direction, 'IN')))
      .orderBy(asc(messages.createdAt))
      .then((rows) => rows.slice(-1));
    const steps = await db()
      .select({ toolName: agentSteps.toolName })
      .from(agentSteps)
      .where(eq(agentSteps.messageId, last!.id))
      .orderBy(asc(agentSteps.createdAt));
    return steps.flatMap((s) => (s.toolName ? [s.toolName] : []));
  }

  async lastToolResult(name: string): Promise<any> {
    const conv = await this.conversation();
    const rows = await db()
      .select()
      .from(agentSteps)
      .where(and(eq(agentSteps.conversationId, conv.id), eq(agentSteps.toolName, name)))
      .orderBy(asc(agentSteps.createdAt));
    return rows.at(-1)?.toolResult;
  }
}
