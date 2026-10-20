import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../../src/db/client.js';
import { bookings, conversations, services } from '../../src/db/schema.js';
import { closeRedis } from '../../src/lib/redis.js';
import { moneyAmounts } from '../../src/server/agent/text.js';
import { createBooking } from '../../src/server/bookings.js';
import { Caller, captureJobs, createSalon, TZ, type Fixture } from '../fixtures.js';
import { resetDb } from '../helpers.js';

/**
 * The ten agent scenarios from spec §10, written as conversation scripts against the mock
 * LLM. Every message goes through the real inbound pipeline, tools, guardrails and DB.
 */

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
let seq = 0;
const newCaller = () => new Caller(`+1555200${String(1000 + ++seq).slice(-4)}`, jobs);
const local = (days: number, hour: number, minute = 0) =>
  DateTime.now().setZone(TZ).plus({ days }).set({ hour, minute, second: 0, millisecond: 0 });
const spoken = (d: DateTime) =>
  `${d.toFormat('LLLL d')} at ${d.toFormat('h:mm a').toLowerCase().replace(':00', '')}`;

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

async function existingBooking(
  caller: Caller,
  start: DateTime,
  serviceId = fx.services.haircut,
  staffId = fx.staff.mia,
) {
  await caller.missCall();
  const customer = await caller.customer();
  const booking = await createBooking({
    businessId: fx.businessId,
    customerId: customer.id,
    serviceId,
    staffId,
    start: start.toJSDate(),
    customerName: 'Sam Rivera',
    source: 'MANUAL',
  });
  await jobs.drain(); // staff-made booking → confirmation SMS to the customer
  return booking;
}

describe('agent scenarios (mock LLM)', () => {
  it('1. happy-path booking: missed call → greeting → slots → name → confirm → booked', async () => {
    const caller = newCaller();
    await caller.missCall();
    expect(await caller.outbound()).toEqual([
      expect.stringContaining('Sorry we missed your call at Test Salon'),
    ]);

    const offer = await caller.reply('Hi, can I book a haircut tomorrow after 2?');
    expect(await caller.lastTools()).toEqual(['update_state', 'check_availability']);
    expect(offer).toContain(
      `Here's what I have for ${local(1, 0).toFormat('ccc d LLL')} after 2:00 PM`,
    );
    expect(offer).toMatch(/1\) .+ with (Mia|Leo)/);

    expect(await caller.reply('2')).toBe('Great choice! What name should I put the booking under?');
    const confirm = await caller.reply('Sarah Lee');
    expect(await caller.lastTools()).toEqual(['update_state', 'create_booking']);
    expect(confirm).toMatch(
      /^Haircut with (Mia|Leo), \w{3} \d{1,2} \w{3} at \d{1,2}:\d{2} (AM|PM), correct\?$/,
    );
    expect(await db().select().from(bookings)).toHaveLength(0); // nothing booked before the caller agrees

    const done = await caller.reply('Yes please');
    expect(done).toMatch(/^You're booked! Haircut with/);
    const [b] = await db().select().from(bookings);
    expect(b).toMatchObject({
      status: 'CONFIRMED',
      source: 'AI',
      customerName: 'Sarah Lee',
      priceCents: 4500,
    });
    expect(DateTime.fromJSDate(b!.startsAt, { zone: TZ }).hour).toBeGreaterThanOrEqual(14);
    const conv = await caller.conversation();
    expect(conv.status).toBe('BOOKED');
    expect(conv.intent).toBe('BOOK');
    expect(jobs.all.map((j) => j.name)).toEqual(
      expect.arrayContaining(['notify-booking', 'calendar-sync']),
    );
  });

  it('2. requested slot is taken, so alternatives are offered', async () => {
    const other = newCaller();
    const at3 = local(1, 15);
    await existingBooking(other, at3, fx.services.beard, fx.staff.mia);

    const caller = newCaller();
    await caller.missCall();
    const reply = await caller.reply(`Can I get a beard trim on ${spoken(at3)}?`);
    const result = await caller.lastToolResult('check_availability');
    expect(result).toMatchObject({ requestedAvailable: false, reason: 'TAKEN' });
    expect(reply).toContain(
      `Sorry, ${at3.toFormat('ccc d LLL')} at 3:00 PM is taken. Closest openings:`,
    );
    expect(result.slots.length).toBeGreaterThan(0);
    for (const s of result.slots) expect(new Date(s.start).getTime()).not.toBe(at3.toMillis());
  });

  it('3. reschedule an existing booking', async () => {
    const caller = newCaller();
    const original = local(3, 10);
    const booking = await existingBooking(caller, original);
    const target = local(4, 13);

    const ask = await caller.reply('I need to reschedule my haircut');
    expect(await caller.lastTools()).toEqual(['update_state']);
    expect(ask).toContain(
      `What day would you like to move your Haircut on ${original.toFormat('ccc d LLL')}, 10:00 AM to?`,
    );

    const offer = await caller.reply(spoken(target));
    expect(await caller.lastTools()).toEqual(['check_availability']);
    expect(offer).toContain(`1) ${target.toFormat('ccc d LLL')}, 1:00 PM`);

    const confirm = await caller.reply('1');
    expect(confirm).toMatch(
      new RegExp(
        `^Move your booking to Haircut with \\w+, ${target.toFormat('ccc d LLL')} at 1:00 PM, correct\\?$`,
      ),
    );
    const done = await caller.reply('yes');
    expect(done).toMatch(/^Done! Your booking is now Haircut/);
    const [b] = await db().select().from(bookings).where(eq(bookings.id, booking.id));
    expect(b!.startsAt.getTime()).toBe(target.toMillis());
    expect(b!.status).toBe('CONFIRMED');
  });

  it('4. cancel an existing booking (after confirmation)', async () => {
    const caller = newCaller();
    const booking = await existingBooking(caller, local(2, 11));
    const confirm = await caller.reply('Please cancel my appointment');
    expect(await caller.lastTools()).toEqual(['update_state', 'cancel_booking']);
    expect(confirm).toMatch(/^Cancel your Haircut with Mia, .+ at 11:00 AM, correct\?$/);
    expect((await db().select().from(bookings).where(eq(bookings.id, booking.id)))[0]!.status).toBe(
      'CONFIRMED',
    );

    expect(await caller.reply('yes')).toMatch(/^Your Haircut with Mia, .+ is cancelled\./);
    expect((await db().select().from(bookings).where(eq(bookings.id, booking.id)))[0]!.status).toBe(
      'CANCELLED',
    );
  });

  it('5. FAQ answered from business data', async () => {
    const caller = newCaller();
    await caller.missCall();
    expect(await caller.reply('Do you have parking?')).toBe(
      'Yes, free parking is behind the building.',
    );
    expect(await caller.reply("What's your cancellation policy?")).toBe(
      'Please give us 24 hours notice to cancel. Late cancellations are charged $20.',
    );
    expect((await caller.conversation()).intent).toBe('FAQ');
    expect(await db().select().from(bookings)).toHaveLength(0);
  });

  it('6. price for a service that does not exist is not invented', async () => {
    const caller = newCaller();
    await caller.missCall();
    const reply = await caller.reply('How much is a tattoo?');
    expect(reply).toContain(`I don't have a price for "tattoo"`);
    // Only real service prices may appear.
    for (const cents of moneyAmounts(reply)) expect([4500, 2000, 9000]).toContain(cents);
    const known = await caller.reply('How much is a beard trim?');
    expect(known).toBe(
      'A Beard Trim is $20 and takes about 30 minutes. Would you like to book one?',
    );
  });

  it('7. "talk to a human" escalates and pauses the AI', async () => {
    const caller = newCaller();
    await caller.missCall();
    const reply = await caller.reply('Can I talk to a real person please?');
    expect(await caller.lastTools()).toEqual(['update_state', 'escalate_to_human']);
    expect(reply).toBe(
      "I've passed this to our team. A member of staff will text you here shortly.",
    );
    const conv = await caller.conversation();
    expect(conv).toMatchObject({
      status: 'NEEDS_HUMAN',
      mode: 'HUMAN',
      needsHumanReason: 'Caller asked to talk to a person',
    });
    expect(jobs.all.some((j) => j.name === 'notify-handoff')).toBe(true);

    const { result, replies } = await caller.say('Hello? Anyone there?');
    expect(result.kind).toBe('human');
    expect(replies).toEqual([]);
  });

  it('8. STOP opt-out is honoured immediately; START resubscribes', async () => {
    const caller = newCaller();
    await caller.missCall();
    const { result, replies } = await caller.say('STOP');
    expect(result.kind).toBe('opted-out');
    expect(replies).toEqual([expect.stringContaining('Reply START to resubscribe')]);
    expect((await caller.customer()).optedOut).toBe(true);
    expect((await caller.conversation()).status).toBe('CLOSED');

    // A later missed call and messages get no texts at all.
    expect((await caller.missCall()).kind).toBe('opted-out');
    expect((await caller.say('book a haircut tomorrow')).replies).toEqual([]);

    const back = await caller.say('START');
    expect(back.result.kind).toBe('opted-in');
    expect((await caller.customer()).optedOut).toBe(false);
  });

  it('9. an ambiguous date is confirmed before slots are offered', async () => {
    const caller = newCaller();
    await caller.missCall();
    const monday = DateTime.now().setZone(TZ).startOf('week').plus({ weeks: 1 });
    const ask = await caller.reply("I'd like a haircut sometime next week");
    expect(await caller.lastTools()).toEqual(['update_state', 'check_availability']);
    expect(ask).toBe(`Just to check: do you mean the week of ${monday.toFormat('ccc d LLL')}?`);
    expect((await caller.lastToolResult('check_availability')).slots).toEqual([]);

    const offer = await caller.reply('yes');
    expect(await caller.lastTools()).toEqual(['check_availability']);
    expect(offer).toContain(`Here's what I have for the week of ${monday.toFormat('ccc d LLL')}:`);
    const slots = (await caller.lastToolResult('check_availability')).slots as { start: string }[];
    for (const s of slots) {
      const t = new Date(s.start).getTime();
      expect(t).toBeGreaterThanOrEqual(monday.toMillis());
      expect(t).toBeLessThan(monday.plus({ weeks: 1 }).toMillis());
    }
  });

  it('10. after 12 agent turns the conversation escalates to a person', async () => {
    const caller = newCaller();
    await caller.missCall();
    for (let i = 0; i < 12; i++) {
      expect(await caller.reply(`what about the weather ${i}`)).toContain(
        "I'm not sure I can help with that",
      );
    }
    const final = await caller.reply('and the weather again?');
    expect(final).toContain("I'll pass you to a member of our team");
    expect(await caller.lastTools()).toEqual(['escalate_to_human']);
    const conv = await caller.conversation();
    expect(conv).toMatchObject({ status: 'NEEDS_HUMAN', mode: 'HUMAN' });
    expect(conv.agentTurns).toBe(12);
    const rows = await db().select().from(conversations).where(eq(conversations.id, conv.id));
    expect(rows[0]!.needsHumanReason).toContain('12-turn limit');
  });
});

describe('agent follow-ups (mock LLM)', () => {
  it('remembers the service when the date comes in a later message', async () => {
    const caller = newCaller();
    await caller.missCall();
    expect(await caller.reply("I'd like to book a beard trim")).toBe(
      'Sure, Beard Trim it is! What day and time work for you?',
    );
    const offer = await caller.reply('tomorrow afternoon');
    expect(await caller.lastTools()).toEqual(['update_state', 'check_availability']);
    expect(offer).toContain(
      `Here's what I have for ${local(1, 0).toFormat('ccc d LLL')} (afternoon)`,
    );
  });
});

describe('mock agent understanding (regressions found while seeding)', () => {
  it('a price answer leads straight into booking ("yes, tomorrow afternoon")', async () => {
    const caller = newCaller();
    await caller.missCall();
    expect(await caller.reply('How much is a beard trim?')).toBe(
      'A Beard Trim is $20 and takes about 30 minutes. Would you like to book one?',
    );
    const offer = await caller.reply('Yes, tomorrow afternoon please');
    expect(offer).toContain(
      `Here's what I have for ${local(1, 0).toFormat('ccc d LLL')} (afternoon)`,
    );
    expect((await caller.lastToolResult('check_availability')).service).toBe('Beard Trim');
  });

  it('"yes" without a date asks for one; "no thanks" ends politely', async () => {
    const a = newCaller();
    await a.missCall();
    await a.reply('How much is a haircut?');
    expect(await a.reply('yes')).toBe('Great! What day and time work for you?');
    const b = newCaller();
    await b.missCall();
    await b.reply('How much is a haircut?');
    expect(await b.reply('no thanks')).toBe('No problem! Anything else I can help with?');
  });

  it('prefers the more specific service name and matches FAQ wording loosely', async () => {
    await db().insert(services).values({
      businessId: fx.businessId,
      name: 'Kids Haircut',
      durationMin: 30,
      priceCents: 2500,
    });
    const caller = newCaller();
    await caller.missCall();
    expect(await caller.reply('How much is a kids haircut for my son?')).toContain(
      'A Kids Haircut is $25',
    );
    expect(await caller.reply('Is there parking near you?')).toBe(
      'Yes, free parking is behind the building.',
    );
  });

  it('re-asks for the name when the reply is not one', async () => {
    const caller = newCaller();
    await caller.missCall();
    await caller.reply('Can I book a haircut tomorrow after 2?');
    await caller.reply('1');
    expect(await caller.reply('x7 99')).toBe(
      "Sorry, I didn't catch that. What name should I put the booking under?",
    );
    expect(await caller.reply('Dana Wells')).toMatch(/, correct\?$/);
  });
});
