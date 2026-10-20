import { and, asc, eq, gt, inArray, lt, ne } from 'drizzle-orm';
import { DateTime } from 'luxon';

import { db, type DbOrTx } from '../db/client.js';
import {
  bookings,
  businesses,
  customers,
  notifications,
  openingHours,
  services,
  serviceStaff,
  staff,
  staffHours,
} from '../db/schema.js';
import {
  checkSlot,
  findSlots,
  formatSlot,
  type AvailabilityInput,
  type Slot,
  type SlotCheck,
} from './availability/engine.js';
import { calendarFor } from './providers/calendar.js';
import { cancelJob, enqueue } from './queue.js';
import { now as clockNow } from '../lib/clock.js';

export class BookingError extends Error {
  constructor(
    readonly code:
      | 'SLOT_TAKEN'
      | 'OUTSIDE_HOURS'
      | 'TOO_SOON'
      | 'NOT_FOUND'
      | 'NOT_ACTIVE'
      | 'STAFF_NOT_QUALIFIED',
    message: string,
  ) {
    super(message);
  }
}

const EXCLUSION_VIOLATION = '23P01';
const isOverlap = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === EXCLUSION_VIOLATION || e?.cause?.code === EXCLUSION_VIOLATION;
};

/** Everything the availability engine needs, minus the date window. */
export async function availabilityBase(
  conn: DbOrTx,
  businessId: string,
  serviceId: string,
  window: { from: Date; to: Date },
  opts: { excludeBookingId?: string; now?: Date } = {},
): Promise<Omit<AvailabilityInput, 'from' | 'to'> & { serviceName: string; priceCents: number }> {
  const [business] = await conn.select().from(businesses).where(eq(businesses.id, businessId));
  const [service] = await conn
    .select()
    .from(services)
    .where(and(eq(services.id, serviceId), eq(services.businessId, businessId)));
  if (!business || !service) throw new BookingError('NOT_FOUND', 'Service not found');
  if (!service.active) throw new BookingError('NOT_ACTIVE', 'Service is not offered right now');

  const hours = await conn
    .select()
    .from(openingHours)
    .where(eq(openingHours.businessId, businessId));
  const qualified = await conn
    .select({ id: staff.id, name: staff.name })
    .from(serviceStaff)
    .innerJoin(staff, eq(staff.id, serviceStaff.staffId))
    .where(and(eq(serviceStaff.serviceId, serviceId), eq(staff.active, true)));
  const ids = qualified.map((s) => s.id);
  const sHours = ids.length
    ? await conn.select().from(staffHours).where(inArray(staffHours.staffId, ids))
    : [];

  // Busy ranges: confirmed bookings overlapping the window (with a day of slack for buffers).
  const slackFrom = new Date(window.from.getTime() - 24 * 3600_000);
  const slackTo = new Date(window.to.getTime() + 24 * 3600_000);
  const busyRows = ids.length
    ? await conn
        .select({
          staffId: bookings.staffId,
          start: bookings.startsAt,
          end: bookings.blockedUntil,
          id: bookings.id,
        })
        .from(bookings)
        .where(
          and(
            inArray(bookings.staffId, ids),
            eq(bookings.status, 'CONFIRMED'),
            lt(bookings.startsAt, slackTo),
            gt(bookings.blockedUntil, slackFrom),
            opts.excludeBookingId ? ne(bookings.id, opts.excludeBookingId) : undefined,
          ),
        )
    : [];
  const external = await (
    await calendarFor(businessId)
  )
    .externalBusy(slackFrom, slackTo)
    .catch(() => []);

  return {
    timezone: business.timezone,
    openingHours: hours.map((h) => ({ weekday: h.weekday, start: h.open, end: h.close })),
    staff: qualified.map((s) => ({
      ...s,
      hours: sHours
        .filter((h) => h.staffId === s.id)
        .map((h) => ({ weekday: h.weekday, start: h.start, end: h.end })),
    })),
    service: { durationMin: service.durationMin, bufferMin: service.bufferMin },
    busy: [
      ...busyRows.map((b) => ({ staffId: b.staffId, start: b.start, end: b.end })),
      ...external.flatMap((e) => ids.map((staffId) => ({ staffId, start: e.start, end: e.end }))),
    ],
    now: opts.now ?? clockNow(),
    serviceName: service.name,
    priceCents: service.priceCents,
  };
}

export async function searchSlots(params: {
  businessId: string;
  serviceId: string;
  from: Date;
  to: Date;
  staffId?: string;
  now?: Date;
  excludeBookingId?: string;
  limit?: number;
}): Promise<{ slots: Slot[]; timezone: string }> {
  const base = await availabilityBase(db(), params.businessId, params.serviceId, params, params);
  return {
    slots: findSlots(
      { ...base, from: params.from, to: params.to, staffId: params.staffId },
      params.limit ?? 5,
    ),
    timezone: base.timezone,
  };
}

/** Exact-start check, used before asking for confirmation and inside the booking transaction. */
export async function checkExactSlot(params: {
  businessId: string;
  serviceId: string;
  start: Date;
  staffId?: string;
  now?: Date;
  excludeBookingId?: string;
}): Promise<SlotCheck & { timezone: string }> {
  const window = { from: params.start, to: new Date(params.start.getTime() + 60_000) };
  const base = await availabilityBase(db(), params.businessId, params.serviceId, window, params);
  const candidates = params.staffId ? [params.staffId] : base.staff.map((s) => s.id).sort();
  // Report the most useful failure: "taken" beats "outside hours" (someone works then).
  let result: SlotCheck = { ok: false, reason: 'OUTSIDE_HOURS' };
  for (const staffId of candidates) {
    const r = checkSlot(base, params.start, staffId);
    if (r.ok) return { ...r, timezone: base.timezone };
    if (r.reason !== 'OUTSIDE_HOURS') result = r;
  }
  return { ...result, timezone: base.timezone };
}

export interface BookingSummary {
  id: string;
  serviceName: string;
  staffName: string;
  startsAt: Date;
  label: string;
  priceCents: number;
}

async function summarize(conn: DbOrTx, bookingId: string): Promise<BookingSummary> {
  const [row] = await conn
    .select({
      id: bookings.id,
      serviceName: services.name,
      staffName: staff.name,
      startsAt: bookings.startsAt,
      priceCents: bookings.priceCents,
      timezone: businesses.timezone,
    })
    .from(bookings)
    .innerJoin(services, eq(services.id, bookings.serviceId))
    .innerJoin(staff, eq(staff.id, bookings.staffId))
    .innerJoin(businesses, eq(businesses.id, bookings.businessId))
    .where(eq(bookings.id, bookingId));
  if (!row) throw new BookingError('NOT_FOUND', 'Booking not found');
  return { ...row, label: formatSlot(row.startsAt, row.timezone) };
}

export const describeBooking = (b: BookingSummary) =>
  `${b.serviceName} with ${b.staffName}, ${b.label}`;

export type Actor = 'agent' | 'staff';

async function afterChange(
  bookingId: string,
  businessId: string,
  event: 'created' | 'rescheduled' | 'cancelled',
  by: Actor,
) {
  const summary = await summarize(db(), bookingId);
  const title =
    event === 'created'
      ? 'New booking'
      : event === 'rescheduled'
        ? 'Booking rescheduled'
        : 'Booking cancelled';
  await db()
    .insert(notifications)
    .values({
      businessId,
      createdAt: clockNow(),
      kind: `booking.${event}`,
      title,
      body: describeBooking(summary),
      link: `/calendar?booking=${bookingId}`,
    });
  await enqueue(
    'notify-booking',
    { bookingId, event, by },
    { jobId: `notify-${event}-${bookingId}-${Date.now()}` },
  );
  await enqueue(
    'calendar-sync',
    { bookingId, event },
    { jobId: `cal-${event}-${bookingId}-${Date.now()}` },
  );
  if (event !== 'cancelled') await scheduleReminder(bookingId, summary.startsAt);
}

export const reminderJobId = (bookingId: string, startsAt: Date) =>
  `reminder-${bookingId}-${startsAt.getTime()}`;

/** Reminder SMS 24 h before; the job id carries the start time, so a reschedule makes a new one. */
export async function scheduleReminder(bookingId: string, startsAt: Date, now = clockNow()) {
  const delayMs = startsAt.getTime() - 24 * 3600_000 - now.getTime();
  if (delayMs <= 0) return;
  await enqueue(
    'reminder',
    { bookingId, startsAt: startsAt.toISOString() },
    { jobId: reminderJobId(bookingId, startsAt), delayMs },
  );
}

export async function createBooking(params: {
  businessId: string;
  customerId: string;
  serviceId: string;
  staffId: string;
  start: Date;
  customerName: string;
  notes?: string;
  source: 'AI' | 'MANUAL';
  conversationId?: string;
  now?: Date;
}): Promise<BookingSummary> {
  const check = await checkExactSlot(params);
  if (!check.ok) {
    throw new BookingError(
      check.reason === 'TAKEN' ? 'SLOT_TAKEN' : check.reason,
      check.reason === 'TAKEN' ? 'That time was just taken' : 'That time is not bookable',
    );
  }
  const base = await availabilityBase(db(), params.businessId, params.serviceId, {
    from: params.start,
    to: params.start,
  });
  if (!base.staff.some((s) => s.id === params.staffId)) {
    throw new BookingError('STAFF_NOT_QUALIFIED', 'That staff member does not offer this service');
  }
  const end = new Date(params.start.getTime() + base.service.durationMin * 60_000);
  const blockedUntil = new Date(end.getTime() + base.service.bufferMin * 60_000);
  let id: string;
  try {
    // The exclusion constraint is the real guarantee: two concurrent inserts for overlapping
    // ranges can both pass the check above, but only one commits.
    const [row] = await db()
      .insert(bookings)
      .values({
        businessId: params.businessId,
        customerId: params.customerId,
        serviceId: params.serviceId,
        staffId: params.staffId,
        conversationId: params.conversationId,
        startsAt: params.start,
        endsAt: end,
        blockedUntil,
        source: params.source,
        customerName: params.customerName,
        notes: params.notes,
        priceCents: base.priceCents,
        createdAt: clockNow(),
      })
      .returning({ id: bookings.id });
    id = row!.id;
  } catch (err) {
    if (isOverlap(err)) throw new BookingError('SLOT_TAKEN', 'That time was just taken');
    throw err;
  }
  await db()
    .update(customers)
    .set({ name: params.customerName })
    .where(eq(customers.id, params.customerId));
  await afterChange(id, params.businessId, 'created', params.source === 'AI' ? 'agent' : 'staff');
  return summarize(db(), id);
}

export async function getBooking(bookingId: string, businessId: string) {
  const [b] = await db()
    .select()
    .from(bookings)
    .where(and(eq(bookings.id, bookingId), eq(bookings.businessId, businessId)));
  return b ?? null;
}

export async function rescheduleBooking(params: {
  businessId: string;
  bookingId: string;
  newStart: Date;
  staffId?: string;
  now?: Date;
  by?: Actor;
}): Promise<BookingSummary> {
  const booking = await getBooking(params.bookingId, params.businessId);
  if (!booking) throw new BookingError('NOT_FOUND', 'Booking not found');
  if (booking.status !== 'CONFIRMED') throw new BookingError('NOT_ACTIVE', 'Booking is not active');
  // Prefer the same staff member; otherwise anyone qualified who is free.
  let check = await checkExactSlot({
    businessId: params.businessId,
    serviceId: booking.serviceId,
    start: params.newStart,
    staffId: params.staffId ?? booking.staffId,
    excludeBookingId: booking.id,
    now: params.now,
  });
  if (!check.ok && !params.staffId) {
    check = await checkExactSlot({
      businessId: params.businessId,
      serviceId: booking.serviceId,
      start: params.newStart,
      excludeBookingId: booking.id,
      now: params.now,
    });
  }
  if (!check.ok)
    throw new BookingError(
      check.reason === 'TAKEN' ? 'SLOT_TAKEN' : check.reason,
      'That time is not available',
    );
  const duration = booking.endsAt.getTime() - booking.startsAt.getTime();
  const buffer = booking.blockedUntil.getTime() - booking.endsAt.getTime();
  try {
    await db()
      .update(bookings)
      .set({
        staffId: check.slot.staffId,
        startsAt: params.newStart,
        endsAt: new Date(params.newStart.getTime() + duration),
        blockedUntil: new Date(params.newStart.getTime() + duration + buffer),
        reminderSentAt: null,
      })
      .where(eq(bookings.id, booking.id));
  } catch (err) {
    if (isOverlap(err)) throw new BookingError('SLOT_TAKEN', 'That time was just taken');
    throw err;
  }
  await cancelJob('reminder', reminderJobId(booking.id, booking.startsAt));
  await afterChange(booking.id, params.businessId, 'rescheduled', params.by ?? 'staff');
  return summarize(db(), booking.id);
}

export async function cancelBooking(params: {
  businessId: string;
  bookingId: string;
  by?: Actor;
}): Promise<BookingSummary> {
  const booking = await getBooking(params.bookingId, params.businessId);
  if (!booking) throw new BookingError('NOT_FOUND', 'Booking not found');
  if (booking.status !== 'CONFIRMED') throw new BookingError('NOT_ACTIVE', 'Booking is not active');
  await db()
    .update(bookings)
    .set({ status: 'CANCELLED', cancelledAt: clockNow() })
    .where(and(eq(bookings.id, booking.id), eq(bookings.status, 'CONFIRMED')));
  await cancelJob('reminder', reminderJobId(booking.id, booking.startsAt));
  await afterChange(booking.id, params.businessId, 'cancelled', params.by ?? 'staff');
  return summarize(db(), booking.id);
}

export async function upcomingBookingsFor(customerId: string, timezone: string, now = clockNow()) {
  const rows = await db()
    .select({
      id: bookings.id,
      serviceId: bookings.serviceId,
      serviceName: services.name,
      staffName: staff.name,
      startsAt: bookings.startsAt,
    })
    .from(bookings)
    .innerJoin(services, eq(services.id, bookings.serviceId))
    .innerJoin(staff, eq(staff.id, bookings.staffId))
    .where(
      and(
        eq(bookings.customerId, customerId),
        eq(bookings.status, 'CONFIRMED'),
        gt(bookings.startsAt, now),
      ),
    )
    .orderBy(asc(bookings.startsAt));
  return rows.map((r) => ({
    ...r,
    startsAt: r.startsAt.toISOString(),
    label: formatSlot(r.startsAt, timezone),
  }));
}

/** Local calendar day bounds in the business timezone. */
export function localDayRange(date: Date, timezone: string) {
  const d = DateTime.fromJSDate(date, { zone: timezone }).startOf('day');
  return { from: d.toJSDate(), to: d.plus({ days: 1 }).toJSDate() };
}
