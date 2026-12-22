import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';

import { config } from '../config.js';
import { db } from '../db/client.js';
import {
  businesses,
  calls,
  conversations,
  customers,
  messages,
  notifications,
} from '../db/schema.js';
import { logger } from '../lib/logger.js';
import { maskPhone } from '../lib/phone.js';
import { enqueue } from './queue.js';
import { telephony } from './providers/telephony.js';
import { now as clockNow } from '../lib/clock.js';

export const DEDUP_WINDOW_MS = 30 * 60_000;
const OPT_OUT = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT']);
const OPT_IN = new Set(['START', 'UNSTOP']);
export const MISSED_STATUSES = new Set(['no-answer', 'busy', 'failed', 'canceled']);

export const DEFAULT_GREETING =
  "Hi! Sorry we missed your call at {business}. I'm the virtual assistant. How can I help? You can book, ask a question, or ask us to call you back.";

export const renderGreeting = (template: string, businessName: string) =>
  (template || DEFAULT_GREETING)
    .replaceAll('{business}', businessName)
    .replaceAll('{Business}', businessName);

const keyword = (body: string) =>
  body
    .trim()
    .toUpperCase()
    .replace(/[.!]+$/, '');

async function businessByNumber(phoneNumber: string) {
  const [b] = await db().select().from(businesses).where(eq(businesses.phoneNumber, phoneNumber));
  return b ?? null;
}

async function upsertCustomer(businessId: string, phone: string) {
  const [row] = await db()
    .insert(customers)
    .values({ businessId, phone, createdAt: clockNow() })
    .onConflictDoUpdate({ target: [customers.businessId, customers.phone], set: { phone } })
    .returning();
  return row!;
}

/** The caller's open conversation if it was active in the last 30 minutes. */
async function recentOpenConversation(customerId: string, now: Date) {
  const [c] = await db()
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.customerId, customerId),
        // Voice calls keep their own conversation; texting never continues a call transcript.
        eq(conversations.channel, 'SMS'),
        ne(conversations.status, 'CLOSED'),
        gt(conversations.lastMessageAt, new Date(now.getTime() - DEDUP_WINDOW_MS)),
      ),
    )
    .orderBy(desc(conversations.lastMessageAt))
    .limit(1);
  return c ?? null;
}

export type MissedCallResult =
  | { kind: 'ignored'; reason: 'unknown-number' | 'not-missed' }
  | { kind: 'duplicate'; callId: string }
  | { kind: 'opted-out'; callId: string }
  | { kind: 'reused'; callId: string; conversationId: string }
  | { kind: 'created'; callId: string; conversationId: string };

/**
 * A missed call (Twilio voice status callback or the simulator's "Call & miss"). Idempotent on
 * the call SID. Opens a conversation (or reuses one from the last 30 minutes) and queues the
 * greeting SMS on the realtime queue.
 */
export async function handleMissedCall(input: {
  businessNumber: string;
  callerNumber: string;
  callSid: string;
  status: string;
  now?: Date;
}): Promise<MissedCallResult> {
  const now = input.now ?? clockNow();
  if (!MISSED_STATUSES.has(input.status)) return { kind: 'ignored', reason: 'not-missed' };
  const business = await businessByNumber(input.businessNumber);
  if (!business) return { kind: 'ignored', reason: 'unknown-number' };
  const customer = await upsertCustomer(business.id, input.callerNumber);

  const [call] = await db()
    .insert(calls)
    .values({
      businessId: business.id,
      customerId: customer.id,
      providerCallSid: input.callSid,
      status: input.status,
      createdAt: now,
    })
    .onConflictDoNothing({ target: calls.providerCallSid })
    .returning();
  if (!call) {
    const [existing] = await db()
      .select({ id: calls.id })
      .from(calls)
      .where(eq(calls.providerCallSid, input.callSid));
    return { kind: 'duplicate', callId: existing!.id };
  }
  logger.info(
    { business: business.id, caller: maskPhone(input.callerNumber), status: input.status },
    'missed call',
  );
  if (customer.optedOut) return { kind: 'opted-out', callId: call.id };

  const open = await recentOpenConversation(customer.id, now);
  if (open) {
    await db().update(calls).set({ conversationId: open.id }).where(eq(calls.id, call.id));
    return { kind: 'reused', callId: call.id, conversationId: open.id };
  }
  const [conversation] = await db()
    .insert(conversations)
    .values({
      businessId: business.id,
      customerId: customer.id,
      lastMessageAt: now,
      createdAt: now,
    })
    .returning();
  await db().update(calls).set({ conversationId: conversation!.id }).where(eq(calls.id, call.id));
  await enqueue('greeting', { callId: call.id }, { jobId: `greeting-${call.id}` });
  return { kind: 'created', callId: call.id, conversationId: conversation!.id };
}

/** Sends an SMS in a conversation and records it. Opted-out customers are never texted. */
export async function sendMessage(
  conversationId: string,
  body: string,
  sender: 'AI' | 'HUMAN' | 'SYSTEM',
  opts: { force?: boolean } = {},
) {
  const [row] = await db()
    .select({ business: businesses, customer: customers })
    .from(conversations)
    .innerJoin(businesses, eq(businesses.id, conversations.businessId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(eq(conversations.id, conversationId));
  if (!row) throw new Error('Conversation not found');
  if (row.customer.optedOut && !opts.force) {
    logger.info({ conversationId }, 'skipped SMS to an opted-out customer');
    return null;
  }
  const { sid } = await telephony().sendSms({
    from: row.business.phoneNumber,
    to: row.customer.phone,
    body,
  });
  const [message] = await db()
    .insert(messages)
    .values({
      conversationId,
      direction: 'OUT',
      sender,
      body,
      providerSid: sid,
      deliveryStatus: 'sent',
      createdAt: clockNow(),
    })
    .returning();
  await db()
    .update(conversations)
    .set({ lastMessageAt: message!.createdAt })
    .where(eq(conversations.id, conversationId));
  return message!;
}

/**
 * Records a reply in the conversation's own channel: texted for SMS conversations, stored as
 * the spoken line for voice calls (the voice provider speaks it; nothing is texted).
 */
export async function deliver(
  conversationId: string,
  body: string,
  sender: 'AI' | 'HUMAN' | 'SYSTEM',
) {
  const [conv] = await db()
    .select({ channel: conversations.channel })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (conv?.channel !== 'VOICE') return sendMessage(conversationId, body, sender);
  return recordSpoken(conversationId, body, sender);
}

/** Stores a line spoken by the voice agent (or the caller's greeting) without texting it. */
export async function recordSpoken(
  conversationId: string,
  body: string,
  sender: 'AI' | 'HUMAN' | 'SYSTEM',
) {
  const [message] = await db()
    .insert(messages)
    .values({
      conversationId,
      direction: 'OUT',
      sender,
      body,
      deliveryStatus: 'spoken',
      createdAt: clockNow(),
    })
    .returning();
  await db()
    .update(conversations)
    .set({ lastMessageAt: message!.createdAt })
    .where(eq(conversations.id, conversationId));
  return message!;
}

/** Greeting job: the first SMS after a missed call. Records the first-response time. */
export async function sendGreeting(callId: string) {
  const [row] = await db()
    .select({ call: calls, business: businesses })
    .from(calls)
    .innerJoin(businesses, eq(businesses.id, calls.businessId))
    .where(eq(calls.id, callId));
  if (!row?.call.conversationId || row.call.firstResponseMs !== null) return;
  const message = await sendMessage(
    row.call.conversationId,
    renderGreeting(row.business.greetingTemplate, row.business.name),
    'AI',
  );
  if (!message) return;
  await db()
    .update(calls)
    .set({
      firstResponseMs: Math.max(0, message.createdAt.getTime() - row.call.createdAt.getTime()),
    })
    .where(eq(calls.id, callId));
  const minutes = config().FOLLOW_UP_MINUTES;
  if (minutes > 0) {
    await enqueue(
      'follow-up',
      { conversationId: row.call.conversationId, afterMessageId: message.id },
      { jobId: `follow-up-${row.call.conversationId}`, delayMs: minutes * 60_000 },
    );
  }
}

/** One nudge when the caller never replied to the greeting. */
export async function sendFollowUp(conversationId: string, afterMessageId: string) {
  const [conv] = await db()
    .select({ c: conversations, businessName: businesses.name })
    .from(conversations)
    .innerJoin(businesses, eq(businesses.id, conversations.businessId))
    .where(eq(conversations.id, conversationId));
  const [after] = await db().select().from(messages).where(eq(messages.id, afterMessageId));
  if (!conv || !after || conv.c.status !== 'ACTIVE' || conv.c.mode !== 'AI') return;
  // Compared in SQL: JS dates drop the microseconds Postgres keeps.
  const [later] = await db()
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        sql`${messages.createdAt} > (select created_at from messages where id = ${afterMessageId})`,
      ),
    )
    .limit(1);
  if (later) return;
  await sendMessage(
    conversationId,
    `Just checking in from ${conv.businessName}: would you like to book a time, or have us call you back? Reply here anytime.`,
    'AI',
  );
}

export type InboundResult =
  | { kind: 'ignored'; reason: 'unknown-number' }
  | { kind: 'duplicate' }
  | {
      kind: 'opted-out' | 'opted-in' | 'stored' | 'human' | 'queued';
      conversationId: string;
      messageId: string;
    };

/** Inbound SMS (Twilio webhook or simulator). Idempotent on the provider message SID. */
export async function handleInboundSms(input: {
  to: string;
  from: string;
  body: string;
  sid: string;
  now?: Date;
}) {
  const now = input.now ?? clockNow();
  const business = await businessByNumber(input.to);
  if (!business) return { kind: 'ignored', reason: 'unknown-number' } satisfies InboundResult;
  const customer = await upsertCustomer(business.id, input.from);
  const body = input.body.trim().slice(0, 1600);

  let conversation = await latestConversation(customer.id);
  if (!conversation || conversation.status === 'CLOSED') {
    const [created] = await db()
      .insert(conversations)
      .values({
        businessId: business.id,
        customerId: customer.id,
        lastMessageAt: now,
        createdAt: now,
      })
      .returning();
    conversation = created!;
  }
  const [message] = await db()
    .insert(messages)
    .values({
      conversationId: conversation.id,
      direction: 'IN',
      sender: 'CUSTOMER',
      body,
      providerSid: input.sid,
      createdAt: now,
    })
    .onConflictDoNothing({ target: messages.providerSid })
    .returning();
  if (!message) return { kind: 'duplicate' } satisfies InboundResult;
  await db()
    .update(conversations)
    .set({ lastMessageAt: now, lastInboundAt: now })
    .where(eq(conversations.id, conversation.id));
  const ids = { conversationId: conversation.id, messageId: message.id };
  const kw = keyword(body);
  const silent = config().TELEPHONY_PROVIDER === 'twilio' && config().TWILIO_HANDLES_OPT_OUT;

  if (OPT_OUT.has(kw)) {
    await db()
      .update(customers)
      .set({ optedOut: true, optedOutAt: now })
      .where(eq(customers.id, customer.id));
    await db()
      .update(conversations)
      .set({ status: 'CLOSED' })
      .where(eq(conversations.id, conversation.id));
    if (!silent) {
      await sendMessage(
        conversation.id,
        `You're unsubscribed from ${business.name} texts and won't get more messages. Reply START to resubscribe.`,
        'SYSTEM',
        { force: true },
      );
    }
    logger.info({ business: business.id, caller: maskPhone(input.from) }, 'customer opted out');
    return { kind: 'opted-out', ...ids } satisfies InboundResult;
  }
  if (customer.optedOut) {
    if (OPT_IN.has(kw) || kw === 'YES') {
      await db()
        .update(customers)
        .set({ optedOut: false, optedOutAt: null })
        .where(eq(customers.id, customer.id));
      if (!silent) {
        await sendMessage(
          conversation.id,
          `You're resubscribed to ${business.name} texts. How can we help?`,
          'SYSTEM',
        );
      }
      return { kind: 'opted-in', ...ids } satisfies InboundResult;
    }
    return { kind: 'stored', ...ids } satisfies InboundResult;
  }
  if (OPT_IN.has(kw)) return { kind: 'stored', ...ids } satisfies InboundResult;

  if (conversation.mode === 'HUMAN') {
    await db()
      .update(conversations)
      .set({ status: 'NEEDS_HUMAN' })
      .where(eq(conversations.id, conversation.id));
    await db()
      .insert(notifications)
      .values({
        createdAt: now,
        businessId: business.id,
        kind: 'conversation.reply',
        title: 'Customer replied',
        body: body.slice(0, 140),
        link: `/conversations/${conversation.id}`,
      });
    return { kind: 'human', ...ids } satisfies InboundResult;
  }
  await enqueue('agent-reply', ids, { jobId: `agent-${message.id}` });
  return { kind: 'queued', ...ids } satisfies InboundResult;
}

async function latestConversation(customerId: string) {
  const [c] = await db()
    .select()
    .from(conversations)
    .where(and(eq(conversations.customerId, customerId), eq(conversations.channel, 'SMS')))
    .orderBy(desc(conversations.lastMessageAt))
    .limit(1);
  return c ?? null;
}

/** Serialises agent work per conversation across worker processes (session advisory lock). */
export async function withConversationLock<T>(
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const { getPool } = await import('../db/client.js');
  const client = await getPool().connect();
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [conversationId]);
    try {
      return await fn();
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', [conversationId]);
    }
  } finally {
    client.release();
  }
}

export async function takeOver(conversationId: string, businessId: string) {
  const [c] = await db()
    .update(conversations)
    .set({
      mode: 'HUMAN',
      status: sql`case when ${conversations.status} = 'CLOSED' then 'CLOSED'::conversation_status else 'NEEDS_HUMAN'::conversation_status end`,
    })
    .where(and(eq(conversations.id, conversationId), eq(conversations.businessId, businessId)))
    .returning();
  return c ?? null;
}

export async function handBack(conversationId: string, businessId: string) {
  const [c] = await db()
    .update(conversations)
    .set({ mode: 'AI', status: 'ACTIVE', needsHumanReason: null, agentTurns: 0 })
    .where(and(eq(conversations.id, conversationId), eq(conversations.businessId, businessId)))
    .returning();
  return c ?? null;
}
