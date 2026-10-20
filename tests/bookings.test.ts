import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../src/db/client.js';
import { bookings, customers } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import {
  BookingError,
  cancelBooking,
  createBooking,
  reminderJobId,
  rescheduleBooking,
} from '../src/server/bookings.js';
import { sendReminder } from '../src/server/notifications.js';
import { captureJobs, Caller, createSalon, TZ, type Fixture } from './fixtures.js';
import { resetDb } from './helpers.js';

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
let customerIds: string[];
const at = (days: number, hour: number, minute = 0) =>
  DateTime.now()
    .setZone(TZ)
    .plus({ days })
    .set({ hour, minute, second: 0, millisecond: 0 })
    .toJSDate();

beforeEach(async () => {
  await resetDb();
  fx = await createSalon();
  jobs = captureJobs();
  const rows = await db()
    .insert(customers)
    .values(
      Array.from({ length: 10 }, (_, i) => ({
        businessId: fx.businessId,
        phone: `+1555400${1000 + i}`,
      })),
    )
    .returning({ id: customers.id });
  customerIds = rows.map((r) => r.id);
});
afterEach(() => jobs.stop());
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

const book = (
  customerId: string,
  start: Date,
  staffId = fx.staff.mia,
  serviceId = fx.services.haircut,
) =>
  createBooking({
    businessId: fx.businessId,
    customerId,
    serviceId,
    staffId,
    start,
    customerName: 'Test',
    source: 'MANUAL',
  });

describe('no double booking', () => {
  it('10 simultaneous bookings for the same slot → exactly one succeeds', async () => {
    const start = at(3, 11);
    const results = await Promise.allSettled(customerIds.map((c) => book(c, start)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(9);
    for (const f of failed) {
      expect(f.reason).toBeInstanceOf(BookingError);
      expect(['SLOT_TAKEN']).toContain((f.reason as BookingError).code);
    }
    expect(await db().select().from(bookings)).toHaveLength(1);
  });

  it('overlapping (not identical) concurrent bookings, including the buffer, also collide', async () => {
    // Haircut = 45 min + 15 min buffer: 11:00 blocks until 12:00; 11:30 and 11:45 overlap it.
    const results = await Promise.allSettled([
      book(customerIds[0]!, at(3, 11)),
      book(customerIds[1]!, at(3, 11, 30)),
      book(customerIds[2]!, at(3, 11, 45)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('the database itself rejects an overlapping insert (exclusion constraint)', async () => {
    const start = at(3, 14);
    await book(customerIds[0]!, start);
    const row = {
      businessId: fx.businessId,
      customerId: customerIds[1]!,
      serviceId: fx.services.haircut,
      staffId: fx.staff.mia,
      startsAt: new Date(start.getTime() + 30 * 60_000),
      endsAt: new Date(start.getTime() + 75 * 60_000),
      blockedUntil: new Date(start.getTime() + 90 * 60_000),
      customerName: 'Raw insert',
      priceCents: 4500,
    };
    await expect(db().insert(bookings).values(row)).rejects.toMatchObject({
      cause: { code: '23P01' },
    });
    // A different staff member, or a cancelled booking, doesn't collide.
    await db()
      .insert(bookings)
      .values({ ...row, staffId: fx.staff.leo });
    await db()
      .update(bookings)
      .set({ status: 'CANCELLED' })
      .where(eq(bookings.staffId, fx.staff.mia));
    await db().insert(bookings).values(row);
  });

  it('the same slot with another qualified staff member is fine', async () => {
    const start = at(3, 15);
    await book(customerIds[0]!, start, fx.staff.mia);
    await book(customerIds[1]!, start, fx.staff.leo);
    expect(await db().select().from(bookings)).toHaveLength(2);
  });

  it('rejects unqualified staff, closed hours and too-soon starts', async () => {
    await expect(
      book(customerIds[0]!, at(3, 10), fx.staff.mia, fx.services.color),
    ).rejects.toMatchObject({ code: 'OUTSIDE_HOURS' });
    await expect(book(customerIds[0]!, at(3, 20))).rejects.toMatchObject({ code: 'OUTSIDE_HOURS' });
    await expect(book(customerIds[0]!, new Date(Date.now() + 10 * 60_000))).rejects.toMatchObject({
      code: 'TOO_SOON',
    });
  });
});

describe('reminders and changes', () => {
  it('a booking more than 24 h ahead gets a reminder job exactly 24 h before', async () => {
    const start = at(3, 10);
    const b = await book(customerIds[0]!, start);
    const reminder = jobs.delayed().find((j) => j.name === 'reminder')!;
    expect(reminder.opts.jobId).toBe(reminderJobId(b.id, start));
    expect(
      Math.abs(Date.now() + reminder.opts.delayMs! - (start.getTime() - 24 * 3600_000)),
    ).toBeLessThan(5_000);
  });

  it('reschedule moves the booking (keeping staff when free) and makes a new reminder', async () => {
    const b = await book(customerIds[0]!, at(3, 10));
    const moved = await rescheduleBooking({
      businessId: fx.businessId,
      bookingId: b.id,
      newStart: at(4, 13),
    });
    expect(moved.staffName).toBe('Mia');
    expect(
      jobs
        .delayed()
        .filter((j) => j.name === 'reminder')
        .map((j) => j.opts.jobId),
    ).toEqual([reminderJobId(b.id, at(3, 10)), reminderJobId(b.id, at(4, 13))]);
    // Mia busy at the new time → another qualified staff member takes it.
    await book(customerIds[1]!, at(5, 10), fx.staff.mia);
    const switched = await rescheduleBooking({
      businessId: fx.businessId,
      bookingId: b.id,
      newStart: at(5, 10),
    });
    expect(switched.staffName).toBe('Leo');
  });

  it('cancelled or rescheduled bookings never get a stale reminder', async () => {
    const caller = new Caller('+15554009999', jobs);
    await caller.missCall();
    const customer = await caller.customer();
    const b = await book(customer.id, at(3, 10));
    await jobs.drain();
    const before = (await caller.outbound()).length;

    await sendReminder(b.id, at(2, 10).toISOString()); // old start time → ignored
    expect((await caller.outbound()).length).toBe(before);

    await sendReminder(b.id, at(3, 10).toISOString());
    const sms = await caller.outbound();
    expect(sms.at(-1)).toMatch(/^Reminder from Test Salon: your Haircut with Mia is tomorrow,/);
    await sendReminder(b.id, at(3, 10).toISOString()); // only once
    expect((await caller.outbound()).length).toBe(sms.length);

    const c = await book(customer.id, at(4, 10));
    await cancelBooking({ businessId: fx.businessId, bookingId: c.id });
    await sendReminder(c.id, at(4, 10).toISOString());
    expect((await caller.outbound()).length).toBe(sms.length);
  });
});
