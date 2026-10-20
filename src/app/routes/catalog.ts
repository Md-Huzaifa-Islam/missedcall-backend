import { and, asc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db, type DbOrTx } from '../../db/client.js';
import { bookings, services, serviceStaff, staff, staffHours } from '../../db/schema.js';
import { businessIdOf, requireOwner, type AppEnv } from '../auth.js';
import { body, conflict, notFound } from '../http.js';
import { serviceFields, staffHoursSchema } from '../validation.js';

async function ownStaffIds(conn: DbOrTx, businessId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await conn
    .select({ id: staff.id })
    .from(staff)
    .where(and(eq(staff.businessId, businessId), inArray(staff.id, ids)));
  if (rows.length !== new Set(ids).size) throw conflict('Unknown staff member');
}

async function ownServiceIds(conn: DbOrTx, businessId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await conn
    .select({ id: services.id })
    .from(services)
    .where(and(eq(services.businessId, businessId), inArray(services.id, ids)));
  if (rows.length !== new Set(ids).size) throw conflict('Unknown service');
}

async function listServices(businessId: string) {
  const rows = await db()
    .select()
    .from(services)
    .where(eq(services.businessId, businessId))
    .orderBy(asc(services.name));
  const links = rows.length
    ? await db()
        .select()
        .from(serviceStaff)
        .where(
          inArray(
            serviceStaff.serviceId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  return rows.map((s) => ({
    ...s,
    staffIds: links.filter((l) => l.serviceId === s.id).map((l) => l.staffId),
  }));
}

async function listStaff(businessId: string) {
  const rows = await db()
    .select()
    .from(staff)
    .where(eq(staff.businessId, businessId))
    .orderBy(asc(staff.name));
  const ids = rows.map((r) => r.id);
  const hours = ids.length
    ? await db().select().from(staffHours).where(inArray(staffHours.staffId, ids))
    : [];
  const links = ids.length
    ? await db().select().from(serviceStaff).where(inArray(serviceStaff.staffId, ids))
    : [];
  return rows.map((s) => ({
    ...s,
    hours: hours
      .filter((h) => h.staffId === s.id)
      .sort((a, b) => a.weekday - b.weekday)
      .map(({ weekday, start, end }) => ({ weekday, start, end })),
    serviceIds: links.filter((l) => l.staffId === s.id).map((l) => l.serviceId),
  }));
}

const serviceInput = serviceFields.extend({ staffIds: z.array(z.string().uuid()).default([]) });
const staffInput = z.object({
  name: z.string().trim().min(1).max(60),
  active: z.boolean().default(true),
  hours: staffHoursSchema.default([]),
  serviceIds: z.array(z.string().uuid()).default([]),
});

export const catalogRoutes = new Hono<AppEnv>()
  .get('/services', async (c) =>
    c.json({ services: await listServices(businessIdOf(c.get('user'))) }),
  )
  .post('/services', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const { staffIds, ...fields } = await body(c, serviceInput);
    const id = await db().transaction(async (tx): Promise<string> => {
      await ownStaffIds(tx, businessId, staffIds);
      const [row] = await tx
        .insert(services)
        .values({ ...fields, businessId })
        .returning();
      if (staffIds.length)
        await tx
          .insert(serviceStaff)
          .values(staffIds.map((staffId) => ({ serviceId: row!.id, staffId })));
      return row!.id;
    });
    return c.json({ service: (await listServices(businessId)).find((s) => s.id === id) }, 201);
  })
  .patch('/services/:id', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const id = c.req.param('id');
    const { staffIds, ...fields } = await body(c, serviceInput.partial());
    await db().transaction(async (tx) => {
      const [row] = await tx
        .update(services)
        .set(fields)
        .where(and(eq(services.id, id), eq(services.businessId, businessId)))
        .returning();
      if (!row) throw notFound('Service');
      if (staffIds) {
        await ownStaffIds(tx, businessId, staffIds);
        await tx.delete(serviceStaff).where(eq(serviceStaff.serviceId, id));
        if (staffIds.length)
          await tx
            .insert(serviceStaff)
            .values(staffIds.map((staffId) => ({ serviceId: id, staffId })));
      }
    });
    return c.json({ service: (await listServices(businessId)).find((s) => s.id === id) });
  })
  /** Services with booking history are deactivated, not deleted. */
  .delete('/services/:id', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const id = c.req.param('id');
    const [used] = await db()
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.serviceId, id))
      .limit(1);
    const where = and(eq(services.id, id), eq(services.businessId, businessId));
    const [row] = used
      ? await db()
          .update(services)
          .set({ active: false })
          .where(where)
          .returning({ id: services.id })
      : await db().delete(services).where(where).returning({ id: services.id });
    if (!row) throw notFound('Service');
    return c.json({ deleted: !used, deactivated: Boolean(used) });
  })
  .get('/staff', async (c) => c.json({ staff: await listStaff(businessIdOf(c.get('user'))) }))
  .post('/staff', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const input = await body(c, staffInput);
    const id = await db().transaction(async (tx): Promise<string> => {
      await ownServiceIds(tx, businessId, input.serviceIds);
      const [row] = await tx
        .insert(staff)
        .values({ businessId, name: input.name, active: input.active })
        .returning();
      if (input.hours.length)
        await tx.insert(staffHours).values(input.hours.map((h) => ({ ...h, staffId: row!.id })));
      if (input.serviceIds.length)
        await tx
          .insert(serviceStaff)
          .values(input.serviceIds.map((serviceId) => ({ serviceId, staffId: row!.id })));
      return row!.id;
    });
    return c.json({ staff: (await listStaff(businessId)).find((s) => s.id === id) }, 201);
  })
  .patch('/staff/:id', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const id = c.req.param('id');
    const input = await body(c, staffInput.partial());
    await db().transaction(async (tx) => {
      const [row] = await tx
        .update(staff)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
        })
        .where(and(eq(staff.id, id), eq(staff.businessId, businessId)))
        .returning();
      if (!row) throw notFound('Staff member');
      if (input.hours) {
        await tx.delete(staffHours).where(eq(staffHours.staffId, id));
        if (input.hours.length)
          await tx.insert(staffHours).values(input.hours.map((h) => ({ ...h, staffId: id })));
      }
      if (input.serviceIds) {
        await ownServiceIds(tx, businessId, input.serviceIds);
        await tx.delete(serviceStaff).where(eq(serviceStaff.staffId, id));
        if (input.serviceIds.length)
          await tx
            .insert(serviceStaff)
            .values(input.serviceIds.map((serviceId) => ({ serviceId, staffId: id })));
      }
    });
    return c.json({ staff: (await listStaff(businessId)).find((s) => s.id === id) });
  })
  /** Staff with bookings are deactivated (history and the calendar keep their name). */
  .delete('/staff/:id', requireOwner, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const id = c.req.param('id');
    const [used] = await db()
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.staffId, id))
      .limit(1);
    const where = and(eq(staff.id, id), eq(staff.businessId, businessId));
    const [row] = used
      ? await db().update(staff).set({ active: false }).where(where).returning({ id: staff.id })
      : await db().delete(staff).where(where).returning({ id: staff.id });
    if (!row) throw notFound('Staff member');
    return c.json({ deleted: !used, deactivated: Boolean(used) });
  });
