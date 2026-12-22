import { and, asc, eq, sql } from 'drizzle-orm';

import { config } from '../config.js';
import { db } from '../db/client.js';
import {
  bookings,
  businesses,
  calls,
  conversations,
  customers,
  messages,
  services,
  staff,
} from '../db/schema.js';
import { now as clockNow } from '../lib/clock.js';
import { logger } from '../lib/logger.js';
import { maskPhone, normalizePhone } from '../lib/phone.js';
import { runAgent } from './agent/agent.js';
import { formatSlotAt } from './availability/engine.js';
import { handleMissedCall, recordSpoken, sendMessage } from './conversations.js';

/**
 * Voice calls answered by the AI receptionist. The voice provider (Vapi, or the browser simulator)
 * does speech-to-text and text-to-speech; each caller utterance runs the same agent, tools and
 * guardrails as SMS, in a conversation whose channel is VOICE.
 */

export const DEFAULT_VOICE_GREETING =
  'Thanks for calling {business}. This is the virtual receptionist. How can I help you today?';

export const AFTER_HANDOFF_LINE =
  "I've let the team know, and someone will call you back shortly. Thanks for calling, goodbye.";

const isPhone = (v: string) => v.startsWith('+');

export interface StartVoiceCall {
  /** The provider's call id, prefixed by source (e.g. `vapi:…`, `sim:…`). Idempotency key. */
  callSid: string;
  businessId?: string;
  businessNumber?: string;
  callerNumber?: string;
  now?: Date;
}

export type VoiceCall = {
  callId: string;
  conversationId: string;
  businessId: string;
  greeting: string;
  created: boolean;
};

async function findBusiness(input: { businessId?: string; businessNumber?: string }) {
  if (input.businessId && /^[0-9a-f-]{36}$/i.test(input.businessId)) {
    const [b] = await db().select().from(businesses).where(eq(businesses.id, input.businessId));
    if (b) return b;
  }
  const number = input.businessNumber ? normalizePhone(input.businessNumber) : null;
  if (number) {
    const [b] = await db().select().from(businesses).where(eq(businesses.phoneNumber, number));
    if (b) return b;
  }
  return null;
}

async function callBySid(callSid: string) {
  const [row] = await db().select().from(calls).where(eq(calls.providerCallSid, callSid));
  return row ?? null;
}

const greetingFor = (businessName: string) =>
  (config().VOICE_GREETING || DEFAULT_VOICE_GREETING).replaceAll('{business}', businessName);

/**
 * Opens a voice call: the call row, a VOICE conversation and the spoken greeting. Idempotent on
 * the call SID, so a provider retry (or a second event for the same call) reuses it.
 */
export async function startVoiceCall(input: StartVoiceCall): Promise<VoiceCall | null> {
  const existing = await callBySid(input.callSid);
  if (existing?.conversationId) {
    const [first] = await db()
      .select({ body: messages.body })
      .from(messages)
      .where(eq(messages.conversationId, existing.conversationId))
      .orderBy(asc(messages.createdAt))
      .limit(1);
    return {
      callId: existing.id,
      conversationId: existing.conversationId,
      businessId: existing.businessId,
      greeting: first?.body ?? '',
      created: false,
    };
  }
  const business = await findBusiness(input);
  if (!business) return null;
  const now = input.now ?? clockNow();
  // Web calls have no caller number; they get a stable placeholder that is never texted.
  const phone =
    (input.callerNumber && normalizePhone(input.callerNumber)) || `web:${input.callSid.slice(-12)}`;
  const [customer] = await db()
    .insert(customers)
    .values({ businessId: business.id, phone, createdAt: now })
    .onConflictDoUpdate({ target: [customers.businessId, customers.phone], set: { phone } })
    .returning();

  const [conversation] = await db()
    .insert(conversations)
    .values({
      businessId: business.id,
      customerId: customer!.id,
      channel: 'VOICE',
      lastMessageAt: now,
      lastInboundAt: now,
      createdAt: now,
    })
    .returning();
  const [call] = await db()
    .insert(calls)
    .values({
      businessId: business.id,
      customerId: customer!.id,
      conversationId: conversation!.id,
      providerCallSid: input.callSid,
      kind: 'VOICE_AGENT',
      status: 'in-progress',
      firstResponseMs: 0,
      createdAt: now,
    })
    .onConflictDoNothing({ target: calls.providerCallSid })
    .returning();
  if (!call) {
    // Another request for the same call won the race: drop ours and use theirs.
    await db().delete(conversations).where(eq(conversations.id, conversation!.id));
    return startVoiceCall(input);
  }
  const greeting = greetingFor(business.name);
  await recordSpoken(conversation!.id, greeting, 'AI');
  logger.info(
    { business: business.id, caller: maskPhone(phone), callSid: input.callSid },
    'voice call answered',
  );
  return {
    callId: call.id,
    conversationId: conversation!.id,
    businessId: business.id,
    greeting,
    created: true,
  };
}

export type VoiceTurnResult = { reply: string; handedOff: boolean };

/**
 * One caller utterance → one spoken reply. Idempotent on `turnKey`: a provider that resends the
 * same turn gets the reply already given instead of a second agent run.
 */
export async function voiceTurn(input: {
  conversationId: string;
  callSid: string;
  turnKey: string;
  text: string;
  now?: Date;
}): Promise<VoiceTurnResult> {
  const now = input.now ?? clockNow();
  const text = input.text.trim().slice(0, 1000);
  const [conv] = await db()
    .select()
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (!conv) throw new Error('Voice conversation not found');

  const sid = `${input.callSid}#${input.turnKey}`;
  await db()
    .insert(messages)
    .values({
      conversationId: conv.id,
      direction: 'IN',
      sender: 'CUSTOMER',
      body: text || '(silence)',
      providerSid: sid,
      createdAt: now,
    })
    .onConflictDoNothing({ target: messages.providerSid });
  const [inbound] = await db().select().from(messages).where(eq(messages.providerSid, sid));
  await db()
    .update(conversations)
    .set({ lastMessageAt: now, lastInboundAt: now })
    .where(eq(conversations.id, conv.id));

  if (conv.mode === 'AI' && conv.status !== 'CLOSED' && conv.status !== 'NEEDS_HUMAN')
    await runAgent(conv.id, { now });

  const [reply] = await db()
    .select({ body: messages.body })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        eq(messages.direction, 'OUT'),
        sql`${messages.createdAt} > (select created_at from messages where id = ${inbound!.id})`,
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(1);
  const [after] = await db()
    .select({ status: conversations.status, mode: conversations.mode })
    .from(conversations)
    .where(eq(conversations.id, conv.id));
  const handedOff = after?.status === 'NEEDS_HUMAN' || after?.mode === 'HUMAN';
  if (reply) return { reply: reply.body, handedOff };
  // Staff took over, or the call was already handed off: no agent reply, so close politely.
  await recordSpoken(conv.id, AFTER_HANDOFF_LINE, 'SYSTEM');
  return { reply: AFTER_HANDOFF_LINE, handedOff: true };
}

export type EndVoiceCall = {
  callSid: string;
  endedReason?: string;
  startedAt?: Date;
  endedAt?: Date;
  durationSec?: number;
  recordingUrl?: string;
  summary?: string;
};

export type EndVoiceCallResult =
  | { kind: 'unknown-call' }
  | { kind: 'duplicate' }
  | { kind: 'ended'; outcome: 'BOOKED' | 'NEEDS_HUMAN' | 'ANSWERED' | 'TEXTED_BACK' | 'SILENT' };

/**
 * End of a voice call (Vapi end-of-call report, or the simulator's hang up). Stores the call
 * details once, then follows up: a booking made on the call is confirmed by SMS, and a caller
 * who hung up before saying anything gets the usual missed-call text.
 */
export async function endVoiceCall(input: EndVoiceCall): Promise<EndVoiceCallResult> {
  const call = await callBySid(input.callSid);
  if (!call?.conversationId) return { kind: 'unknown-call' };
  const endedAt = input.endedAt ?? clockNow();
  const startedAt = input.startedAt ?? call.createdAt;
  const [updated] = await db()
    .update(calls)
    .set({
      status: 'completed',
      endedAt,
      endedReason: input.endedReason?.slice(0, 120) ?? null,
      durationSec:
        input.durationSec !== undefined
          ? Math.round(input.durationSec)
          : Math.max(0, Math.round((endedAt.getTime() - startedAt.getTime()) / 1000)),
      recordingUrl: input.recordingUrl?.startsWith('https://') ? input.recordingUrl : null,
      summary: input.summary?.slice(0, 2000) ?? null,
    })
    .where(and(eq(calls.id, call.id), sql`${calls.endedAt} is null`))
    .returning();
  if (!updated) return { kind: 'duplicate' };

  const [row] = await db()
    .select({ conv: conversations, customer: customers, business: businesses })
    .from(conversations)
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .innerJoin(businesses, eq(businesses.id, conversations.businessId))
    .where(eq(conversations.id, call.conversationId));
  if (!row) return { kind: 'unknown-call' };
  const { conv, customer, business } = row;

  const spoke = await db()
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conv.id),
        eq(messages.direction, 'IN'),
        sql`${messages.body} <> '(silence)'`,
      ),
    )
    .limit(1);
  if (!spoke.length) {
    await db().update(conversations).set({ status: 'CLOSED' }).where(eq(conversations.id, conv.id));
    if (!isPhone(customer.phone) || customer.optedOut) return { kind: 'ended', outcome: 'SILENT' };
    // Hung up before speaking: treat it like a missed call and text them back.
    await handleMissedCall({
      businessNumber: business.phoneNumber,
      callerNumber: customer.phone,
      callSid: `${input.callSid}#sms`,
      status: 'no-answer',
    });
    return { kind: 'ended', outcome: 'TEXTED_BACK' };
  }

  if (conv.status === 'NEEDS_HUMAN') return { kind: 'ended', outcome: 'NEEDS_HUMAN' };

  const booked = await db()
    .select({ startsAt: bookings.startsAt, service: services.name, staff: staff.name })
    .from(bookings)
    .innerJoin(services, eq(services.id, bookings.serviceId))
    .innerJoin(staff, eq(staff.id, bookings.staffId))
    .where(and(eq(bookings.conversationId, conv.id), eq(bookings.status, 'CONFIRMED')))
    .orderBy(asc(bookings.startsAt));
  if (booked.length) {
    if (isPhone(customer.phone)) {
      const lines = booked.map(
        (b) => `${b.service} with ${b.staff}, ${formatSlotAt(b.startsAt, business.timezone)}`,
      );
      await sendMessage(
        conv.id,
        `${business.name}: thanks for calling! You're booked for ${lines.join('; ')}. Reply here if you need to change it.`,
        'SYSTEM',
      );
    }
    return { kind: 'ended', outcome: 'BOOKED' };
  }
  if (conv.status === 'ACTIVE')
    await db().update(conversations).set({ status: 'CLOSED' }).where(eq(conversations.id, conv.id));
  return { kind: 'ended', outcome: 'ANSWERED' };
}
