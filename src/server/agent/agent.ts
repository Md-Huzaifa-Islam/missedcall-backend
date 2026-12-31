import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db/client.js';
import {
  agentSteps,
  businesses,
  conversations,
  customers,
  faqs,
  messages,
  openingHours,
  services,
  serviceStaff,
  staff,
} from '../../db/schema.js';
import { logger } from '../../lib/logger.js';
import { upcomingBookingsFor } from '../bookings.js';
import { deliver, withConversationLock } from '../conversations.js';
import { checkReply, MAX_AGENT_TURNS, safeFallback, tidy, tidySpoken } from './guardrails.js';
import { llm } from './llm/index.js';
import type { AgentContext, ChatItem } from './llm/types.js';
import { systemPrompt } from './prompt.js';
import type { AgentState } from './state.js';
import { TOOL_SPECS } from './tool-schemas.js';
import { escalate, executeTool, type ToolEnv } from './tools.js';
import { now as clockNow } from '../../lib/clock.js';

export const HISTORY_LIMIT = 20;

/** Fixed lines the agent falls back on, worded for the channel (a caller on the phone can't "reply"). */
const LINES = {
  SMS: {
    turnLimit:
      "I'll pass you to a member of our team so you get the right help. Someone will text you here shortly.",
    error:
      "Sorry, I'm having trouble right now. I've let the team know and someone will text you shortly.",
    unclear: (name: string) =>
      `Sorry, I didn't quite get that. Could you say it another way, or reply CALL to have ${name} phone you?`,
  },
  VOICE: {
    turnLimit:
      "I'll pass you to a member of our team so you get the right help. Someone will call you back shortly.",
    error:
      "Sorry, I'm having trouble right now. I've let the team know and someone will call you back shortly.",
    unclear: () => "Sorry, I didn't catch that. Could you say it another way?",
  },
} as const;
const MAX_TOOL_ROUNDS = 6;

export type AgentRunResult =
  | { kind: 'skipped'; reason: string }
  | { kind: 'replied'; reply: string; steps: number }
  | { kind: 'escalated'; reply: string; reason: string };

async function loadContext(
  businessId: string,
  customerId: string,
  state: AgentState,
  now: Date,
  channel: 'SMS' | 'VOICE' = 'SMS',
) {
  const [business] = await db().select().from(businesses).where(eq(businesses.id, businessId));
  const [customer] = await db().select().from(customers).where(eq(customers.id, customerId));
  if (!business || !customer)
    throw new Error('Conversation references missing business or customer');
  const svc = await db()
    .select()
    .from(services)
    .where(and(eq(services.businessId, businessId), eq(services.active, true)))
    .orderBy(asc(services.name));
  const staffRows = await db()
    .select({ id: staff.id, name: staff.name })
    .from(staff)
    .where(and(eq(staff.businessId, businessId), eq(staff.active, true)))
    .orderBy(asc(staff.name));
  const links = svc.length
    ? await db()
        .select()
        .from(serviceStaff)
        .where(
          inArray(
            serviceStaff.serviceId,
            svc.map((s) => s.id),
          ),
        )
    : [];
  const faqRows = await db()
    .select()
    .from(faqs)
    .where(eq(faqs.businessId, businessId))
    .orderBy(asc(faqs.createdAt));
  const hours = await db()
    .select()
    .from(openingHours)
    .where(eq(openingHours.businessId, businessId));
  const ctx: AgentContext = {
    now,
    business: {
      id: business.id,
      name: business.name,
      timezone: business.timezone,
      tone: business.tone,
      about: business.about,
      address: business.address,
    },
    services: svc.map((s) => ({
      id: s.id,
      name: s.name,
      durationMin: s.durationMin,
      priceCents: s.priceCents,
      staff: staffRows.filter((m) => links.some((l) => l.serviceId === s.id && l.staffId === m.id)),
    })),
    staff: staffRows,
    faqs: faqRows.map((f) => ({ question: f.question, answer: f.answer })),
    customer: { name: customer.name },
    upcomingBookings: await upcomingBookingsFor(customerId, business.timezone, now),
    state,
    channel,
  };
  return { ctx, hours };
}

/**
 * Answers the newest customer message(s) of a conversation: a tool-calling loop over the
 * validated tools, then output guardrails, then one reply in the conversation's channel (an SMS,
 * or the line the voice agent speaks). Serialised per conversation.
 */
export async function runAgent(
  conversationId: string,
  opts: { now?: Date } = {},
): Promise<AgentRunResult> {
  return withConversationLock(conversationId, () =>
    runLocked(conversationId, opts.now ?? clockNow()),
  );
}

async function runLocked(conversationId: string, now: Date): Promise<AgentRunResult> {
  const [conv] = await db()
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (!conv) return { kind: 'skipped', reason: 'not-found' };
  if (conv.mode !== 'AI') return { kind: 'skipped', reason: 'human-mode' };
  if (conv.status === 'CLOSED') return { kind: 'skipped', reason: 'closed' };

  const history = (
    await db()
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.createdAt))
      .limit(HISTORY_LIMIT)
  ).reverse();
  const lastIn = [...history].reverse().find((m) => m.direction === 'IN');
  if (!lastIn) return { kind: 'skipped', reason: 'no-inbound' };
  const answered = await db()
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        // System texts (reminders, staff-made booking notices) don't answer the caller.
        inArray(messages.sender, ['AI', 'HUMAN']),
        // Compared in SQL: JS dates drop the microseconds Postgres keeps.
        sql`${messages.createdAt} > (select created_at from messages where id = ${lastIn.id})`,
      ),
    )
    .limit(1);
  if (answered.length) return { kind: 'skipped', reason: 'already-answered' };

  const state: AgentState = structuredClone(conv.state ?? {});
  const { ctx, hours } = await loadContext(
    conv.businessId,
    conv.customerId,
    state,
    now,
    conv.channel,
  );
  const provider = llm();
  const step = (values: Partial<typeof agentSteps.$inferInsert>) =>
    db()
      .insert(agentSteps)
      .values({
        conversationId,
        messageId: lastIn.id,
        model: provider.name,
        intent: state.intent ?? null,
        createdAt: clockNow(),
        ...values,
      });

  // Guardrail: a conversation that hasn't resolved in 12 agent turns goes to a person.
  if (conv.agentTurns >= MAX_AGENT_TURNS) {
    const reason = `Reached the ${MAX_AGENT_TURNS}-turn limit without resolving`;
    await step({
      toolName: 'escalate_to_human',
      toolArgs: { reason },
      toolResult: { status: 'ESCALATED', by: 'guardrail' },
      model: 'guardrail',
    });
    await escalate(conversationId, conv.businessId, reason);
    const reply = LINES[conv.channel].turnLimit;
    await deliver(conversationId, reply, 'AI');
    await db()
      .update(conversations)
      .set({ intent: 'HUMAN', state: { ...state, intent: 'HUMAN' } })
      .where(eq(conversations.id, conversationId));
    return { kind: 'escalated', reply, reason };
  }

  const transcript: ChatItem[] = history.map((m) =>
    m.direction === 'IN'
      ? { role: 'user', content: m.body }
      : { role: 'assistant', content: m.body },
  );
  const env: ToolEnv = {
    businessId: conv.businessId,
    customerId: conv.customerId,
    conversationId,
    ctx,
    state,
    now,
    inboundAt: lastIn.createdAt,
  };
  const turn: ChatItem[] = [];
  const toolTexts: string[] = [];
  let reply = '';
  let steps = 0;
  const started = performance.now();
  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const t0 = performance.now();
      const res = await provider.next({
        system: systemPrompt(ctx, hours, conv.channel),
        messages: [...transcript, ...turn],
        tools: TOOL_SPECS,
        context: ctx,
      });
      const llmMs = Math.round(performance.now() - t0);
      if (res.memory) state.mock = res.memory;
      if (!res.toolCalls.length) {
        reply = res.text;
        break;
      }
      turn.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls, raw: res.raw });
      for (const callItem of res.toolCalls) {
        const t1 = performance.now();
        const outcome = await executeTool(callItem.name, callItem.args, env);
        steps++;
        const content = JSON.stringify(outcome.result);
        toolTexts.push(content);
        turn.push({ role: 'tool', toolCallId: callItem.id, name: callItem.name, content });
        await step({
          intent: state.intent ?? null,
          toolName: callItem.name,
          toolArgs: (callItem.args ?? {}) as object,
          toolResult: { ok: outcome.ok, ...outcome.result },
          latencyMs: llmMs + Math.round(performance.now() - t1),
          model: res.model,
        });
      }
    }
  } catch (err) {
    logger.error({ err, conversationId }, 'agent failed; handing over to staff');
    const reason = 'The assistant hit an error';
    await step({
      toolName: 'escalate_to_human',
      toolArgs: { reason },
      toolResult: { status: 'ESCALATED', by: 'error' },
      model: 'guardrail',
    });
    await escalate(conversationId, conv.businessId, reason);
    reply = LINES[conv.channel].error;
    await deliver(conversationId, reply, 'AI');
    return { kind: 'escalated', reply, reason };
  }

  if (!reply.trim()) reply = LINES[conv.channel].unclear(ctx.business.name);
  const violations = checkReply(reply, ctx, toolTexts.join(' '));
  if (violations.length) {
    await step({
      toolName: 'guardrail',
      toolArgs: { draft: reply },
      toolResult: { blocked: true, violations },
      model: 'guardrail',
    });
    reply = safeFallback(ctx.business.name);
  }
  reply = conv.channel === 'VOICE' ? tidySpoken(reply) : tidy(reply);

  // Staff may have taken over while the model was thinking: don't talk over them.
  const [fresh] = await db()
    .select({ mode: conversations.mode })
    .from(conversations)
    .where(eq(conversations.id, conversationId));
  if (fresh?.mode !== 'AI' && env.statusChange !== 'NEEDS_HUMAN')
    return { kind: 'skipped', reason: 'taken-over' };

  await deliver(conversationId, reply, 'AI');
  await step({
    toolName: null,
    toolArgs: null,
    toolResult: { reply },
    latencyMs: Math.round(performance.now() - started),
    model: provider.name,
  });

  await db()
    .update(conversations)
    .set({
      state,
      intent: state.intent ?? null,
      agentTurns: conv.agentTurns + 1,
      ...(env.statusChange === 'BOOKED' ? { status: 'BOOKED' as const } : {}),
    })
    .where(eq(conversations.id, conversationId));
  if (env.statusChange === 'NEEDS_HUMAN') {
    await escalate(
      conversationId,
      conv.businessId,
      env.handoffReason ?? 'Caller asked for a person',
    );
    return { kind: 'escalated', reply, reason: env.handoffReason ?? '' };
  }
  return { kind: 'replied', reply, steps };
}
