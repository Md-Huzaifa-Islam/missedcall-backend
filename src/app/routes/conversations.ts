import { and, asc, count, desc, eq, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { db } from '../../db/client.js';
import {
  agentSteps,
  bookings,
  businesses,
  callbacks,
  calls,
  conversations,
  customers,
  messages,
  services,
  staff,
} from '../../db/schema.js';
import { formatSlot } from '../../server/availability/engine.js';
import { handBack, sendMessage, takeOver } from '../../server/conversations.js';
import { businessIdOf, requireAuth, type AppEnv } from '../auth.js';
import { body, HttpError, notFound, query } from '../http.js';
import { phoneSchema } from '../validation.js';

const STATUSES = ['ACTIVE', 'BOOKED', 'NEEDS_HUMAN', 'CLOSED'] as const;

async function ownConversation(id: string, businessId: string) {
  const parsed = z.string().uuid().safeParse(id);
  if (!parsed.success) throw notFound('Conversation');
  const [c] = await db()
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.businessId, businessId)));
  if (!c) throw notFound('Conversation');
  return c;
}

/** The caller's open SMS conversation, or a new staff-led one, for texting after a voice call. */
async function smsFollowUp(customerId: string, businessId: string) {
  const [customer] = await db().select().from(customers).where(eq(customers.id, customerId));
  if (!customer?.phone.startsWith('+'))
    throw new HttpError(409, 'NO_PHONE', 'This caller used a web call and has no number to text');
  const [open] = await db()
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.customerId, customerId),
        eq(conversations.channel, 'SMS'),
        ne(conversations.status, 'CLOSED'),
      ),
    )
    .orderBy(desc(conversations.lastMessageAt))
    .limit(1);
  if (open) return open;
  const [created] = await db()
    .insert(conversations)
    .values({ businessId, customerId, mode: 'HUMAN', status: 'ACTIVE' })
    .returning();
  return created!;
}

export const conversationRoutes = new Hono<AppEnv>()
  .use('*', requireAuth)
  .get('/', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const q = query(
      c,
      z.object({
        status: z.enum(STATUSES).optional(),
        q: z.string().trim().max(60).optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(30),
      }),
    );
    const where = and(
      eq(conversations.businessId, businessId),
      q.status ? eq(conversations.status, q.status) : undefined,
      q.q
        ? or(
            ilike(customers.name, `%${q.q}%`),
            ilike(customers.phone, `%${q.q.replace(/[^\d+]/g, '')}%`),
          )
        : undefined,
    );
    const lastMessage = sql<
      string | null
    >`(select body from ${messages} m where m.conversation_id = ${conversations.id} order by m.created_at desc limit 1)`;
    const rows = await db()
      .select({
        id: conversations.id,
        status: conversations.status,
        mode: conversations.mode,
        channel: conversations.channel,
        intent: conversations.intent,
        lastMessageAt: conversations.lastMessageAt,
        createdAt: conversations.createdAt,
        customerName: customers.name,
        customerPhone: customers.phone,
        optedOut: customers.optedOut,
        preview: lastMessage,
      })
      .from(conversations)
      .innerJoin(customers, eq(customers.id, conversations.customerId))
      .where(where)
      .orderBy(desc(conversations.lastMessageAt))
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize);
    const [total] = await db()
      .select({ n: count() })
      .from(conversations)
      .innerJoin(customers, eq(customers.id, conversations.customerId))
      .where(where);
    const counts = await db()
      .select({ status: conversations.status, n: count() })
      .from(conversations)
      .where(eq(conversations.businessId, businessId))
      .groupBy(conversations.status);
    return c.json({
      conversations: rows,
      total: total?.n ?? 0,
      page: q.page,
      pageSize: q.pageSize,
      counts: Object.fromEntries(
        STATUSES.map((s) => [s, counts.find((x) => x.status === s)?.n ?? 0]),
      ),
    });
  })
  /** Owner-started conversation (e.g. returning a voicemail by text). Starts in human mode. */
  .post('/', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const input = await body(
      c,
      z.object({ phone: phoneSchema, body: z.string().trim().min(1).max(1000) }),
    );
    const [customer] = await db()
      .insert(customers)
      .values({ businessId, phone: input.phone })
      .onConflictDoUpdate({
        target: [customers.businessId, customers.phone],
        set: { phone: input.phone },
      })
      .returning();
    if (customer!.optedOut)
      throw new HttpError(409, 'OPTED_OUT', 'This number has opted out of texts');
    const [conv] = await db()
      .insert(conversations)
      .values({ businessId, customerId: customer!.id, mode: 'HUMAN', status: 'ACTIVE' })
      .returning();
    await sendMessage(conv!.id, input.body, 'HUMAN');
    return c.json({ conversation: conv }, 201);
  })
  .get('/:id', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const conv = await ownConversation(c.req.param('id'), businessId);
    const [business] = await db()
      .select({ timezone: businesses.timezone })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    const [customer] = await db().select().from(customers).where(eq(customers.id, conv.customerId));
    const thread = await db()
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conv.id))
      .orderBy(asc(messages.createdAt));
    const steps = await db()
      .select()
      .from(agentSteps)
      .where(eq(agentSteps.conversationId, conv.id))
      .orderBy(asc(agentSteps.createdAt));
    const customerBookings = await db()
      .select({
        id: bookings.id,
        status: bookings.status,
        startsAt: bookings.startsAt,
        priceCents: bookings.priceCents,
        service: services.name,
        staff: staff.name,
        source: bookings.source,
      })
      .from(bookings)
      .innerJoin(services, eq(services.id, bookings.serviceId))
      .innerJoin(staff, eq(staff.id, bookings.staffId))
      .where(eq(bookings.customerId, conv.customerId))
      .orderBy(desc(bookings.startsAt))
      .limit(10);
    const cbs = await db()
      .select()
      .from(callbacks)
      .where(eq(callbacks.conversationId, conv.id))
      .orderBy(desc(callbacks.createdAt));
    const callRows = await db()
      .select({
        id: calls.id,
        kind: calls.kind,
        status: calls.status,
        createdAt: calls.createdAt,
        firstResponseMs: calls.firstResponseMs,
        endedAt: calls.endedAt,
        endedReason: calls.endedReason,
        durationSec: calls.durationSec,
        recordingUrl: calls.recordingUrl,
        summary: calls.summary,
      })
      .from(calls)
      .where(eq(calls.conversationId, conv.id))
      .orderBy(asc(calls.createdAt));
    return c.json({
      conversation: { ...conv, state: { ...conv.state, mock: undefined } },
      customer,
      messages: thread,
      steps,
      calls: callRows,
      bookings: customerBookings.map((b) => ({
        ...b,
        label: formatSlot(b.startsAt, business!.timezone),
      })),
      callbacks: cbs,
    });
  })
  .post('/:id/takeover', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    await ownConversation(c.req.param('id'), businessId);
    return c.json({ conversation: await takeOver(c.req.param('id'), businessId) });
  })
  .post('/:id/handback', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    await ownConversation(c.req.param('id'), businessId);
    return c.json({ conversation: await handBack(c.req.param('id'), businessId) });
  })
  .post('/:id/reply', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    let conv = await ownConversation(c.req.param('id'), businessId);
    const input = await body(c, z.object({ body: z.string().trim().min(1).max(1000) }));
    // A call transcript can't be texted into: follow up in the caller's SMS conversation.
    if (conv.channel === 'VOICE') conv = await smsFollowUp(conv.customerId, businessId);
    // Replying by hand implies a takeover, so the AI never talks over staff.
    if (conv.mode !== 'HUMAN') await takeOver(conv.id, businessId);
    const message = await sendMessage(conv.id, input.body, 'HUMAN');
    if (!message) throw new HttpError(409, 'OPTED_OUT', 'This customer has opted out of texts');
    await db()
      .update(conversations)
      .set({ status: 'ACTIVE' })
      .where(
        and(
          eq(conversations.id, conv.id),
          inArray(conversations.status, ['NEEDS_HUMAN', 'CLOSED']),
        ),
      );
    return c.json({ message, conversationId: conv.id }, 201);
  })
  .post('/:id/close', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    await ownConversation(c.req.param('id'), businessId);
    const [conv] = await db()
      .update(conversations)
      .set({ status: 'CLOSED' })
      .where(eq(conversations.id, c.req.param('id')))
      .returning();
    return c.json({ conversation: conv });
  });
