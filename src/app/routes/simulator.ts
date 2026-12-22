import { and, asc, desc, eq, inArray, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import {
  agentSteps,
  bookings,
  businesses,
  calls,
  conversations,
  customers,
  devMessages,
  services,
  staff,
} from '../../db/schema.js';
import { mockSid } from '../../lib/ids.js';
import { normalizePhone } from '../../lib/phone.js';
import { formatSlot } from '../../server/availability/engine.js';
import { handleInboundSms, handleMissedCall } from '../../server/conversations.js';
import { endVoiceCall, startVoiceCall, voiceTurn } from '../../server/voice.js';
import { body, HttpError, notFound, query } from '../http.js';
import { rateLimit } from '../rate-limit.js';

const phoneSchema = z.string().transform((v, ctx) => {
  const p = normalizePhone(v);
  if (!p)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Enter a phone number like +1 555 123 4567',
    });
  return p ?? '';
});

/** A simulator voice call that hasn't ended yet. */
async function simCall(callId: string) {
  if (!/^sim:VC[0-9a-f]{32}$/.test(callId)) throw notFound('Call');
  const [call] = await db().select().from(calls).where(eq(calls.providerCallSid, callId));
  if (!call?.conversationId) throw notFound('Call');
  if (call.endedAt) throw new HttpError(409, 'CALL_ENDED', 'This call has ended');
  return call;
}

async function businessOrThrow(id: string) {
  const [b] = await db().select().from(businesses).where(eq(businesses.id, id));
  if (!b) throw notFound('Business');
  return b;
}

// Writes (calls, texts) are limited per IP; reads are polled by the UI, so they get more room.
const writeLimit = rateLimit('simulator', () => config().SIMULATOR_RATE_LIMIT_PER_MINUTE);
const readLimit = rateLimit('simulator-read', () => config().SIMULATOR_RATE_LIMIT_PER_MINUTE * 10);

/**
 * The Phone Simulator (spec §4.6): anyone can play a caller in mock mode. It drives exactly the
 * same functions as the Twilio webhooks; only the transport is fake.
 */
export const simulatorRoutes = new Hono()
  .use('*', async (_c, next) => {
    if (!config().simulatorEnabled)
      throw new HttpError(404, 'NOT_FOUND', 'The simulator is disabled');
    await next();
  })
  .get('/businesses', readLimit, async (c) => {
    const rows = await db()
      .select({
        id: businesses.id,
        name: businesses.name,
        type: businesses.type,
        phoneNumber: businesses.phoneNumber,
        timezone: businesses.timezone,
      })
      .from(businesses)
      .orderBy(asc(businesses.createdAt));
    return c.json({ businesses: rows });
  })
  .post('/call', writeLimit, async (c) => {
    const input = await body(c, z.object({ businessId: z.string().uuid(), phone: phoneSchema }));
    const b = await businessOrThrow(input.businessId);
    const result = await handleMissedCall({
      businessNumber: b.phoneNumber,
      callerNumber: input.phone,
      callSid: mockSid('CA'),
      status: 'no-answer',
    });
    return c.json({ result }, 202);
  })
  .post('/sms', writeLimit, async (c) => {
    const input = await body(
      c,
      z.object({
        businessId: z.string().uuid(),
        phone: phoneSchema,
        body: z.string().trim().min(1).max(1000),
      }),
    );
    const b = await businessOrThrow(input.businessId);
    const sid = mockSid('SM');
    await db().insert(devMessages).values({
      fromNumber: input.phone,
      toNumber: b.phoneNumber,
      body: input.body,
      direction: 'IN',
      providerSid: sid,
    });
    const result = await handleInboundSms({
      to: b.phoneNumber,
      from: input.phone,
      body: input.body,
      sid,
    });
    return c.json({ result }, 202);
  })
  /**
   * Voice simulator: a browser "phone call" to the voice agent. The browser does speech
   * recognition and synthesis; these routes are the same voice functions Vapi drives.
   */
  .post('/voice/start', writeLimit, async (c) => {
    const input = await body(c, z.object({ businessId: z.string().uuid(), phone: phoneSchema }));
    const b = await businessOrThrow(input.businessId);
    const callSid = `sim:${mockSid('VC')}`;
    const call = await startVoiceCall({
      callSid,
      businessId: b.id,
      callerNumber: input.phone,
    });
    if (!call) throw notFound('Business');
    return c.json(
      { callId: callSid, conversationId: call.conversationId, reply: call.greeting },
      201,
    );
  })
  .post('/voice/:callId/say', writeLimit, async (c) => {
    const input = await body(c, z.object({ text: z.string().trim().min(1).max(1000) }));
    const call = await simCall(c.req.param('callId'));
    const result = await voiceTurn({
      conversationId: call.conversationId!,
      callSid: call.providerCallSid!,
      turnKey: mockSid('SM'),
      text: input.text,
    });
    return c.json(result);
  })
  .post('/voice/:callId/hangup', writeLimit, async (c) => {
    const call = await simCall(c.req.param('callId'));
    const result = await endVoiceCall({
      callSid: call.providerCallSid!,
      endedReason: 'customer-ended-call',
    });
    return c.json({ result });
  })
  .get('/thread', readLimit, async (c) => {
    const q = query(c, z.object({ businessId: z.string().uuid(), phone: phoneSchema }));
    const b = await businessOrThrow(q.businessId);
    const thread = await db()
      .select({
        id: devMessages.id,
        direction: devMessages.direction,
        body: devMessages.body,
        createdAt: devMessages.createdAt,
      })
      .from(devMessages)
      .where(
        or(
          and(eq(devMessages.fromNumber, q.phone), eq(devMessages.toNumber, b.phoneNumber)),
          and(eq(devMessages.fromNumber, b.phoneNumber), eq(devMessages.toNumber, q.phone)),
        ),
      )
      .orderBy(asc(devMessages.createdAt))
      .limit(200);
    const [customer] = await db()
      .select()
      .from(customers)
      .where(and(eq(customers.businessId, b.id), eq(customers.phone, q.phone)));
    let internals = null;
    if (customer) {
      const [conv] = await db()
        .select()
        .from(conversations)
        .where(eq(conversations.customerId, customer.id))
        .orderBy(desc(conversations.lastMessageAt))
        .limit(1);
      const steps = conv
        ? await db()
            .select()
            .from(agentSteps)
            .where(eq(agentSteps.conversationId, conv.id))
            .orderBy(desc(agentSteps.createdAt))
            .limit(60)
        : [];
      const upcoming = await db()
        .select({
          id: bookings.id,
          status: bookings.status,
          startsAt: bookings.startsAt,
          service: services.name,
          staff: staff.name,
        })
        .from(bookings)
        .innerJoin(services, eq(services.id, bookings.serviceId))
        .innerJoin(staff, eq(staff.id, bookings.staffId))
        .where(
          and(
            eq(bookings.customerId, customer.id),
            inArray(bookings.status, ['CONFIRMED', 'CANCELLED']),
          ),
        )
        .orderBy(desc(bookings.createdAt))
        .limit(5);
      internals = {
        customer: { name: customer.name, optedOut: customer.optedOut },
        conversation: conv
          ? {
              id: conv.id,
              status: conv.status,
              mode: conv.mode,
              intent: conv.intent,
              agentTurns: conv.agentTurns,
              state: conv.state,
            }
          : null,
        steps: steps.reverse().map((s) => ({
          id: s.id,
          messageId: s.messageId,
          intent: s.intent,
          toolName: s.toolName,
          toolArgs: s.toolArgs,
          toolResult: s.toolResult,
          latencyMs: s.latencyMs,
          model: s.model,
          createdAt: s.createdAt,
        })),
        bookings: upcoming.map((x) => ({ ...x, label: formatSlot(x.startsAt, b.timezone) })),
      };
    }
    return c.json({
      business: { id: b.id, name: b.name, phoneNumber: b.phoneNumber, timezone: b.timezone },
      phone: q.phone,
      messages: thread,
      internals,
    });
  });
