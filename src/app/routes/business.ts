import { randomInt } from 'node:crypto';

import { and, asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import {
  businesses,
  faqs,
  openingHours,
  services,
  serviceStaff,
  staff,
  staffHours,
  users,
} from '../../db/schema.js';
import { DEFAULT_GREETING } from '../../server/conversations.js';
import { businessIdOf, requireOwner, type AppEnv } from '../auth.js';
import { body, conflict, notFound } from '../http.js';
import {
  businessFields,
  faqFields,
  openingHoursSchema,
  phoneSchema,
  serviceFields,
  staffHoursSchema,
} from '../validation.js';

/** Mock numbers: +1 555 01xx-xxxx style, unique per business. */
async function assignMockNumber(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const candidate = `+1555${String(randomInt(0, 10_000_000)).padStart(7, '0')}`;
    const [taken] = await db()
      .select({ id: businesses.id })
      .from(businesses)
      .where(eq(businesses.phoneNumber, candidate));
    if (!taken) return candidate;
  }
  throw new Error('Could not allocate a phone number');
}

const onboardingSchema = z.object({
  business: businessFields.extend({ phoneNumber: phoneSchema.optional() }),
  hours: openingHoursSchema.refine((rows) => rows.length > 0, 'Open at least one day'),
  staff: z
    .array(z.object({ name: z.string().trim().min(1).max(60), hours: staffHoursSchema }))
    .min(1, 'Add at least one staff member')
    .max(50),
  services: z
    .array(serviceFields.extend({ staffNames: z.array(z.string()).min(1, 'Pick who performs it') }))
    .min(1, 'Add at least one service')
    .max(100),
  faqs: z.array(faqFields).max(100).default([]),
});

export const businessRoutes = new Hono<AppEnv>()
  /** Onboarding wizard: creates the business, its hours, staff, services and FAQ in one go. */
  .post('/onboarding', async (c) => {
    const user = c.get('user');
    if (user.businessId) throw conflict('This account already has a business');
    const input = await body(c, onboardingSchema);
    const names = new Set(input.staff.map((s) => s.name));
    for (const s of input.services) {
      for (const n of s.staffNames)
        if (!names.has(n)) throw conflict(`Service "${s.name}" lists unknown staff "${n}"`);
    }
    const twilio = config().TELEPHONY_PROVIDER === 'twilio';
    if (twilio && !input.business.phoneNumber) throw conflict('Enter your Twilio phone number');
    const phoneNumber = twilio ? input.business.phoneNumber! : await assignMockNumber();

    const businessId = await db().transaction(async (tx): Promise<string> => {
      const { phoneNumber: _ignored, ...fields } = input.business;
      const [b] = await tx
        .insert(businesses)
        .values({
          ...fields,
          greetingTemplate: fields.greetingTemplate || DEFAULT_GREETING,
          phoneNumber,
          ownerUserId: user.id,
          onboardedAt: new Date(),
        })
        .returning();
      await tx.insert(openingHours).values(input.hours.map((h) => ({ ...h, businessId: b!.id })));
      const staffRows = await tx
        .insert(staff)
        .values(input.staff.map((s) => ({ businessId: b!.id, name: s.name })))
        .returning();
      const staffByName = new Map(staffRows.map((s) => [s.name, s.id]));
      const hourRows = input.staff.flatMap((s) =>
        s.hours.map((h) => ({ ...h, staffId: staffByName.get(s.name)! })),
      );
      if (hourRows.length) await tx.insert(staffHours).values(hourRows);
      for (const s of input.services) {
        const { staffNames, ...svc } = s;
        const [row] = await tx
          .insert(services)
          .values({ ...svc, businessId: b!.id })
          .returning();
        await tx
          .insert(serviceStaff)
          .values(staffNames.map((n) => ({ serviceId: row!.id, staffId: staffByName.get(n)! })));
      }
      if (input.faqs.length)
        await tx.insert(faqs).values(input.faqs.map((f) => ({ ...f, businessId: b!.id })));
      await tx.update(users).set({ businessId: b!.id }).where(eq(users.id, user.id));
      return b!.id;
    });
    const [b] = await db().select().from(businesses).where(eq(businesses.id, businessId));
    return c.json({ business: b }, 201);
  })
  .get('/business', async (c) => {
    const id = businessIdOf(c.get('user'));
    const [b] = await db().select().from(businesses).where(eq(businesses.id, id));
    if (!b) throw notFound('Business');
    return c.json({ business: b });
  })
  .patch('/business', requireOwner, async (c) => {
    const id = businessIdOf(c.get('user'));
    const input = await body(c, businessFields.partial());
    const [b] = await db().update(businesses).set(input).where(eq(businesses.id, id)).returning();
    return c.json({ business: b });
  })
  .get('/hours', async (c) => {
    const id = businessIdOf(c.get('user'));
    const rows = await db()
      .select()
      .from(openingHours)
      .where(eq(openingHours.businessId, id))
      .orderBy(asc(openingHours.weekday));
    return c.json({ hours: rows.map(({ weekday, open, close }) => ({ weekday, open, close })) });
  })
  .put('/hours', requireOwner, async (c) => {
    const id = businessIdOf(c.get('user'));
    const input = await body(c, z.object({ hours: openingHoursSchema }));
    await db().transaction(async (tx) => {
      await tx.delete(openingHours).where(eq(openingHours.businessId, id));
      if (input.hours.length)
        await tx.insert(openingHours).values(input.hours.map((h) => ({ ...h, businessId: id })));
    });
    return c.json({ hours: input.hours });
  })
  .get('/faqs', async (c) => {
    const id = businessIdOf(c.get('user'));
    return c.json({
      faqs: await db()
        .select()
        .from(faqs)
        .where(eq(faqs.businessId, id))
        .orderBy(asc(faqs.createdAt)),
    });
  })
  .post('/faqs', requireOwner, async (c) => {
    const id = businessIdOf(c.get('user'));
    const input = await body(c, faqFields);
    const [row] = await db()
      .insert(faqs)
      .values({ ...input, businessId: id })
      .returning();
    return c.json({ faq: row }, 201);
  })
  .patch('/faqs/:id', requireOwner, async (c) => {
    const id = businessIdOf(c.get('user'));
    const input = await body(c, faqFields.partial());
    const [row] = await db()
      .update(faqs)
      .set(input)
      .where(and(eq(faqs.id, c.req.param('id')), eq(faqs.businessId, id)))
      .returning();
    if (!row) throw notFound('FAQ');
    return c.json({ faq: row });
  })
  .delete('/faqs/:id', requireOwner, async (c) => {
    const id = businessIdOf(c.get('user'));
    const [row] = await db()
      .delete(faqs)
      .where(and(eq(faqs.id, c.req.param('id')), eq(faqs.businessId, id)))
      .returning({ id: faqs.id });
    if (!row) throw notFound('FAQ');
    return c.body(null, 204);
  });
