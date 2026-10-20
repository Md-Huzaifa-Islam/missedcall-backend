import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db } from '../../db/client.js';
import { bookings, businesses, customers, services, staff } from '../../db/schema.js';
import { allSlots, formatSlot } from '../../server/availability/engine.js';
import {
  availabilityBase,
  BookingError,
  cancelBooking,
  createBooking,
  getBooking,
  rescheduleBooking,
} from '../../server/bookings.js';
import { businessIdOf, type AppEnv } from '../auth.js';
import { body, HttpError, notFound, query } from '../http.js';
import { phoneSchema } from '../validation.js';

const iso = z.string().datetime({ offset: true });

function bookingError(err: unknown): never {
  if (err instanceof BookingError) {
    const status = err.code === 'NOT_FOUND' ? 404 : 409;
    throw new HttpError(status, err.code, err.message);
  }
  throw err;
}

export const bookingRoutes = new Hono<AppEnv>()
  /** Calendar feed: bookings in [from, to). */
  .get('/bookings', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const q = query(
      c,
      z.object({
        from: iso,
        to: iso,
        staffId: z.string().uuid().optional(),
        includeCancelled: z.enum(['true', 'false']).optional(),
      }),
    );
    const [b] = await db()
      .select({ timezone: businesses.timezone })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    const rows = await db()
      .select({
        id: bookings.id,
        status: bookings.status,
        source: bookings.source,
        startsAt: bookings.startsAt,
        endsAt: bookings.endsAt,
        customerName: bookings.customerName,
        customerPhone: customers.phone,
        notes: bookings.notes,
        priceCents: bookings.priceCents,
        serviceId: bookings.serviceId,
        serviceName: services.name,
        staffId: bookings.staffId,
        staffName: staff.name,
        conversationId: bookings.conversationId,
        createdAt: bookings.createdAt,
      })
      .from(bookings)
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(staff, eq(staff.id, bookings.staffId))
      .innerJoin(customers, eq(customers.id, bookings.customerId))
      .where(
        and(
          eq(bookings.businessId, businessId),
          gte(bookings.startsAt, new Date(q.from)),
          lt(bookings.startsAt, new Date(q.to)),
          q.staffId ? eq(bookings.staffId, q.staffId) : undefined,
          // Completed appointments stay on the calendar; cancelled ones only on request.
          q.includeCancelled === 'true'
            ? undefined
            : inArray(bookings.status, ['CONFIRMED', 'COMPLETED']),
        ),
      )
      .orderBy(asc(bookings.startsAt));
    return c.json({
      timezone: b!.timezone,
      bookings: rows.map((r) => ({ ...r, label: formatSlot(r.startsAt, b!.timezone) })),
    });
  })
  /** Manual booking by staff (e.g. a walk-in or a phone call that was answered). */
  .post('/bookings', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const input = await body(
      c,
      z.object({
        serviceId: z.string().uuid(),
        staffId: z.string().uuid(),
        startsAt: iso,
        customerPhone: phoneSchema,
        customerName: z.string().trim().min(1).max(80),
        notes: z.string().trim().max(300).optional(),
      }),
    );
    const [customer] = await db()
      .insert(customers)
      .values({ businessId, phone: input.customerPhone, name: input.customerName })
      .onConflictDoUpdate({
        target: [customers.businessId, customers.phone],
        set: { name: input.customerName },
      })
      .returning();
    const booking = await createBooking({
      businessId,
      customerId: customer!.id,
      serviceId: input.serviceId,
      staffId: input.staffId,
      start: new Date(input.startsAt),
      customerName: input.customerName,
      notes: input.notes,
      source: 'MANUAL',
    }).catch(bookingError);
    return c.json({ booking }, 201);
  })
  .patch('/bookings/:id', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const input = await body(c, z.object({ startsAt: iso, staffId: z.string().uuid().optional() }));
    const booking = await rescheduleBooking({
      businessId,
      bookingId: c.req.param('id'),
      newStart: new Date(input.startsAt),
      staffId: input.staffId,
      by: 'staff',
    }).catch(bookingError);
    return c.json({ booking });
  })
  .post('/bookings/:id/cancel', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const booking = await cancelBooking({
      businessId,
      bookingId: c.req.param('id'),
      by: 'staff',
    }).catch(bookingError);
    return c.json({ booking });
  })
  .post('/bookings/:id/complete', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const existing = await getBooking(c.req.param('id'), businessId);
    if (!existing) throw notFound('Booking');
    const [row] = await db()
      .update(bookings)
      .set({ status: 'COMPLETED' })
      .where(and(eq(bookings.id, existing.id), eq(bookings.status, 'CONFIRMED')))
      .returning();
    if (!row) throw new HttpError(409, 'NOT_ACTIVE', 'Only confirmed bookings can be completed');
    return c.json({ booking: row });
  })
  /** Open start times for a service (every start, every free qualified staff member). */
  .get('/availability', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const q = query(
      c,
      z.object({
        serviceId: z.string().uuid(),
        from: iso,
        to: iso,
        staffId: z.string().uuid().optional(),
      }),
    );
    const from = new Date(q.from);
    const to = new Date(q.to);
    if (to.getTime() - from.getTime() > 31 * 86_400_000)
      throw new HttpError(422, 'RANGE_TOO_LONG', 'Ask for at most 31 days');
    const base = await availabilityBase(db(), businessId, q.serviceId, { from, to }).catch(
      bookingError,
    );
    const slots = allSlots({ ...base, from, to, staffId: q.staffId }).slice(0, 500);
    return c.json({
      timezone: base.timezone,
      slots: slots.map((s) => ({
        start: s.start.toISOString(),
        end: s.end.toISOString(),
        staffId: s.staffId,
        staffName: s.staffName,
        label: formatSlot(s.start, base.timezone),
      })),
    });
  });
