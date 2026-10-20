import { and, asc, count, desc, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { DateTime } from 'luxon';
import { z } from 'zod';

import { db } from '../../db/client.js';
import {
  agentSteps,
  bookings,
  businesses,
  callbacks,
  conversations,
  customers,
  dailySummaries,
  notifications,
  services,
} from '../../db/schema.js';
import { computeDailySummary, dailySeries, kpis } from '../../server/reports.js';
import { businessIdOf, type AppEnv } from '../auth.js';
import { body, notFound, query } from '../http.js';

const range = z.object({ range: z.enum(['7', '30']).default('7') });

async function timezoneOf(businessId: string) {
  const [b] = await db()
    .select({ timezone: businesses.timezone })
    .from(businesses)
    .where(eq(businesses.id, businessId));
  return b!.timezone;
}

export const insightRoutes = new Hono<AppEnv>()
  .get('/dashboard', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const days = Number(query(c, range).range);
    const tz = await timezoneOf(businessId);
    const [needsHuman] = await db()
      .select({ n: count() })
      .from(conversations)
      .where(
        and(eq(conversations.businessId, businessId), eq(conversations.status, 'NEEDS_HUMAN')),
      );
    const [openCallbacks] = await db()
      .select({ n: count() })
      .from(callbacks)
      .where(and(eq(callbacks.businessId, businessId), eq(callbacks.done, false)));
    const today = DateTime.now().setZone(tz).startOf('day');
    const [todayBookings] = await db()
      .select({ n: count() })
      .from(bookings)
      .where(
        and(
          eq(bookings.businessId, businessId),
          eq(bookings.status, 'CONFIRMED'),
          sql`${bookings.startsAt} >= ${today.toJSDate()} and ${bookings.startsAt} < ${today.plus({ days: 1 }).toJSDate()}`,
        ),
      );
    return c.json({
      kpis: await kpis(businessId, days),
      previous: await kpis(businessId, days, new Date(Date.now() - days * 86_400_000)),
      series: await dailySeries(businessId, days, tz),
      needsHuman: needsHuman?.n ?? 0,
      openCallbacks: openCallbacks?.n ?? 0,
      bookingsToday: todayBookings?.n ?? 0,
    });
  })
  .get('/notifications', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const rows = await db()
      .select()
      .from(notifications)
      .where(eq(notifications.businessId, businessId))
      .orderBy(desc(notifications.createdAt))
      .limit(30);
    const [unread] = await db()
      .select({ n: count() })
      .from(notifications)
      .where(and(eq(notifications.businessId, businessId), isNull(notifications.readAt)));
    return c.json({ notifications: rows, unread: unread?.n ?? 0 });
  })
  .post('/notifications/read-all', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    await db()
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.businessId, businessId), isNull(notifications.readAt)));
    return c.body(null, 204);
  })
  .get('/callbacks', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const q = query(c, z.object({ done: z.enum(['true', 'false', 'all']).default('all') }));
    const rows = await db()
      .select({
        id: callbacks.id,
        reason: callbacks.reason,
        preferredTime: callbacks.preferredTime,
        done: callbacks.done,
        doneAt: callbacks.doneAt,
        createdAt: callbacks.createdAt,
        conversationId: callbacks.conversationId,
        customerName: customers.name,
        customerPhone: customers.phone,
      })
      .from(callbacks)
      .innerJoin(customers, eq(customers.id, callbacks.customerId))
      .where(
        and(
          eq(callbacks.businessId, businessId),
          q.done === 'all' ? undefined : eq(callbacks.done, q.done === 'true'),
        ),
      )
      .orderBy(asc(callbacks.done), desc(callbacks.createdAt))
      .limit(200);
    return c.json({ callbacks: rows });
  })
  .patch('/callbacks/:id', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const input = await body(c, z.object({ done: z.boolean() }));
    const [row] = await db()
      .update(callbacks)
      .set({ done: input.done, doneAt: input.done ? new Date() : null })
      .where(and(eq(callbacks.id, c.req.param('id')), eq(callbacks.businessId, businessId)))
      .returning();
    if (!row) throw notFound('Callback');
    return c.json({ callback: row });
  })
  .get('/reports/summary', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const days = Number(query(c, range).range);
    const since = new Date(Date.now() - days * 86_400_000);
    const intents = await db()
      .select({ intent: conversations.intent, n: count() })
      .from(conversations)
      .where(
        and(eq(conversations.businessId, businessId), sql`${conversations.createdAt} >= ${since}`),
      )
      .groupBy(conversations.intent);
    const statuses = await db()
      .select({ status: conversations.status, n: count() })
      .from(conversations)
      .where(
        and(eq(conversations.businessId, businessId), sql`${conversations.createdAt} >= ${since}`),
      )
      .groupBy(conversations.status);
    const topServices = await db()
      .select({
        service: services.name,
        n: count(),
        revenueCents: sql<string>`sum(${bookings.priceCents})`,
      })
      .from(bookings)
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .where(
        and(
          eq(bookings.businessId, businessId),
          eq(bookings.source, 'AI'),
          sql`${bookings.status} <> 'CANCELLED'`,
          sql`${bookings.createdAt} >= ${since}`,
        ),
      )
      .groupBy(services.name)
      .orderBy(desc(count()));
    const [tools] = await db()
      .select({
        calls: count(),
        blocked: sql<number>`count(*) filter (where ${agentSteps.toolName} = 'guardrail')`,
      })
      .from(agentSteps)
      .innerJoin(conversations, eq(conversations.id, agentSteps.conversationId))
      .where(
        and(eq(conversations.businessId, businessId), sql`${agentSteps.createdAt} >= ${since}`),
      );
    return c.json({
      kpis: await kpis(businessId, days),
      intents: intents.map((i) => ({ intent: i.intent ?? 'UNKNOWN', n: i.n })),
      statuses,
      topServices: topServices.map((t) => ({ ...t, revenueCents: Number(t.revenueCents) })),
      agent: { toolCalls: tools?.calls ?? 0, guardrailBlocks: Number(tools?.blocked ?? 0) },
    });
  })
  .get('/reports/daily', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const rows = await db()
      .select()
      .from(dailySummaries)
      .where(eq(dailySummaries.businessId, businessId))
      .orderBy(desc(dailySummaries.localDate))
      .limit(30);
    const today = DateTime.now()
      .setZone(await timezoneOf(businessId))
      .toISODate()!;
    return c.json({ summaries: rows, today: await computeDailySummary(businessId, today) });
  });
