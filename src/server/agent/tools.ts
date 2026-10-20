import { and, eq } from 'drizzle-orm';
import { DateTime } from 'luxon';

import { db } from '../../db/client.js';
import { callbacks, conversations, customers, notifications } from '../../db/schema.js';
import { formatSlot, formatSlotAt, type Slot } from '../availability/engine.js';
import {
  BookingError,
  cancelBooking,
  checkExactSlot,
  createBooking,
  rescheduleBooking,
  searchSlots,
} from '../bookings.js';
import { enqueue } from '../queue.js';
import { parseWhen } from './dates.js';
import type { AgentContext } from './llm/types.js';
import type { AgentState, PendingConfirmation, SlotOption } from './state.js';
import { formatPrice } from './text.js';
import { isToolName, TOOL_ARGS, type ToolArgs, type ToolName } from './tool-schemas.js';
import { now as clockNow } from '../../lib/clock.js';

/** What a tool may touch. The model only ever supplies validated arguments. */
export interface ToolEnv {
  businessId: string;
  customerId: string;
  conversationId: string;
  ctx: AgentContext;
  /** Mutable conversation state; saved by the agent after the turn. */
  state: AgentState;
  now: Date;
  /** When the customer message being answered arrived (confirmation gate). */
  inboundAt: Date;
  /** Set when a tool changes the conversation status. */
  statusChange?: 'BOOKED' | 'NEEDS_HUMAN';
  handoffReason?: string;
}

export type ToolOutcome =
  { ok: true; result: Record<string, unknown> } | { ok: false; result: Record<string, unknown> };

const tz = (env: ToolEnv) => env.ctx.business.timezone;
const option = (s: Slot, timezone: string): SlotOption => ({
  start: s.start.toISOString(),
  staffId: s.staffId,
  staffName: s.staffName,
  label: formatSlot(s.start, timezone),
});

function serviceOf(env: ToolEnv, serviceId: string) {
  const s = env.ctx.services.find((x) => x.id === serviceId);
  if (!s)
    throw new ToolFailure('UNKNOWN_SERVICE', 'No such service. Call get_services for valid ids.');
  return s;
}

function ownBooking(env: ToolEnv, bookingId: string) {
  const b = env.ctx.upcomingBookings.find((x) => x.id === bookingId);
  if (!b)
    throw new ToolFailure(
      'UNKNOWN_BOOKING',
      "That booking isn't one of this caller's upcoming bookings.",
    );
  return b;
}

class ToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The confirm-before-act guardrail, enforced here rather than trusted to the model: an action
 * runs only if the same action was proposed in an earlier turn and the caller has replied since.
 */
function confirmed(env: ToolEnv, want: Omit<PendingConfirmation, 'askedAt' | 'summary'>): boolean {
  const p = env.state.pending;
  if (!p || p.action !== want.action) return false;
  const same =
    p.serviceId === want.serviceId &&
    p.staffId === want.staffId &&
    p.bookingId === want.bookingId &&
    (p.slotStart ? new Date(p.slotStart).getTime() : null) ===
      (want.slotStart ? new Date(want.slotStart).getTime() : null);
  return same && env.inboundAt.getTime() > new Date(p.askedAt).getTime();
}

function propose(env: ToolEnv, pending: Omit<PendingConfirmation, 'askedAt'>) {
  env.state.pending = { ...pending, askedAt: env.now.toISOString() };
  return {
    ok: true as const,
    result: {
      status: 'NEEDS_CONFIRMATION',
      summary: pending.summary,
      instruction:
        'Ask the caller to confirm this exact summary (yes/no). Call again with the same arguments only after they agree.',
    },
  };
}

async function alternativesNear(
  env: ToolEnv,
  serviceId: string,
  around: Date,
  excludeBookingId?: string,
) {
  const day = DateTime.fromJSDate(around, { zone: tz(env) }).startOf('day');
  const { slots } = await searchSlots({
    businessId: env.businessId,
    serviceId,
    from: day.toJSDate(),
    to: day.plus({ days: 7 }).toJSDate(),
    now: env.now,
    excludeBookingId,
    limit: 40,
  });
  return slots
    .map((s) => ({ s, d: Math.abs(s.start.getTime() - around.getTime()) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map((x) => x.s)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
}

const handlers: { [N in ToolName]: (args: ToolArgs<N>, env: ToolEnv) => Promise<ToolOutcome> } = {
  async get_services(_args, env) {
    return {
      ok: true,
      result: {
        services: env.ctx.services.map((s) => ({
          id: s.id,
          name: s.name,
          price: formatPrice(s.priceCents),
          durationMin: s.durationMin,
          staff: s.staff.map((x) => x.name),
        })),
      },
    };
  },

  async check_availability(args, env) {
    const service = serviceOf(env, args.serviceId);
    if (args.staffId && !service.staff.some((s) => s.id === args.staffId)) {
      throw new ToolFailure(
        'STAFF_NOT_QUALIFIED',
        'That staff member does not offer this service.',
      );
    }
    let from: Date;
    let to: Date;
    let interpreted: string;
    let exact: Date | null = null;
    if (args.when) {
      const parsed = parseWhen(args.when, tz(env), env.now);
      if (!parsed)
        return {
          ok: true,
          result: { error: 'DATE_NOT_UNDERSTOOD', message: 'Ask the caller for a day or date.' },
        };
      env.state.serviceId = service.id;
      env.state.serviceName = service.name;
      env.state.staffId = args.staffId;
      if (parsed.ambiguous) {
        env.state.when = {
          text: args.when,
          from: parsed.from.toISOString(),
          to: parsed.to.toISOString(),
          label: parsed.label,
          confirmed: false,
        };
        env.state.offeredSlots = [];
        return {
          ok: true,
          result: {
            interpreted: parsed.label,
            needsConfirmation: `Did you mean ${parsed.label}?`,
            ambiguity: parsed.ambiguous,
            slots: [],
          },
        };
      }
      ({ from, to, exact } = parsed);
      interpreted = parsed.label;
    } else {
      from = new Date(args.dateFrom!);
      to = args.dateTo
        ? new Date(args.dateTo)
        : DateTime.fromJSDate(from, { zone: tz(env) })
            .plus({ days: 1 })
            .toJSDate();
      interpreted = env.state.when?.label ?? formatSlot(from, tz(env));
    }
    if (from < env.now) from = env.now;
    env.state.serviceId = service.id;
    env.state.serviceName = service.name;
    env.state.staffId = args.staffId;
    env.state.when = {
      text: args.when ?? interpreted,
      from: from.toISOString(),
      to: to.toISOString(),
      label: interpreted,
      confirmed: true,
    };

    if (exact) {
      const check = await checkExactSlot({
        businessId: env.businessId,
        serviceId: service.id,
        start: exact,
        staffId: args.staffId,
        now: env.now,
      });
      const requested = formatSlotAt(exact, tz(env));
      const slots = check.ok ? [check.slot] : await alternativesNear(env, service.id, exact);
      env.state.offeredSlots = slots.map((s) => option(s, tz(env)));
      return {
        ok: true,
        result: {
          service: service.name,
          interpreted,
          requested,
          requestedAvailable: check.ok,
          reason: check.ok ? undefined : check.reason,
          slots: env.state.offeredSlots,
        },
      };
    }
    const { slots } = await searchSlots({
      businessId: env.businessId,
      serviceId: service.id,
      from,
      to,
      staffId: args.staffId,
      now: env.now,
    });
    let nextAvailable: SlotOption[] = [];
    if (!slots.length) {
      const later = await searchSlots({
        businessId: env.businessId,
        serviceId: service.id,
        from: to,
        to: new Date(to.getTime() + 14 * 86_400_000),
        staffId: args.staffId,
        now: env.now,
      });
      nextAvailable = later.slots.map((s) => option(s, tz(env)));
    }
    env.state.offeredSlots = slots.length ? slots.map((s) => option(s, tz(env))) : nextAvailable;
    return {
      ok: true,
      result: {
        service: service.name,
        interpreted,
        slots: slots.map((s) => option(s, tz(env))),
        nextAvailable,
      },
    };
  },

  async create_booking(args, env) {
    const service = serviceOf(env, args.serviceId);
    const staff = service.staff.find((s) => s.id === args.staffId);
    if (!staff)
      throw new ToolFailure(
        'STAFF_NOT_QUALIFIED',
        'That staff member does not offer this service.',
      );
    const start = new Date(args.slotStart);
    const summary = `${service.name} with ${staff.name}, ${formatSlotAt(start, tz(env))}`;
    env.state.customerName = args.customerName;
    const want = {
      action: 'BOOK' as const,
      serviceId: service.id,
      staffId: staff.id,
      slotStart: start.toISOString(),
    };
    if (!confirmed(env, want)) {
      const check = await checkExactSlot({
        businessId: env.businessId,
        serviceId: service.id,
        start,
        staffId: staff.id,
        now: env.now,
      });
      if (!check.ok) return takenResult(env, service.id, start, check.reason);
      return propose(env, { ...want, summary });
    }
    try {
      const booking = await createBooking({
        businessId: env.businessId,
        customerId: env.customerId,
        serviceId: service.id,
        staffId: staff.id,
        start,
        customerName: args.customerName,
        notes: args.notes,
        source: 'AI',
        conversationId: env.conversationId,
        now: env.now,
      });
      env.state.pending = undefined;
      env.state.offeredSlots = undefined;
      env.state.bookingId = booking.id;
      env.statusChange = 'BOOKED';
      return {
        ok: true,
        result: {
          status: 'BOOKED',
          bookingId: booking.id,
          summary,
          price: formatPrice(booking.priceCents),
        },
      };
    } catch (err) {
      if (err instanceof BookingError) {
        env.state.pending = undefined;
        return takenResult(env, service.id, start, err.code);
      }
      throw err;
    }
  },

  async reschedule_booking(args, env) {
    const booking = ownBooking(env, args.bookingId);
    const start = new Date(args.newSlotStart);
    const want = {
      action: 'RESCHEDULE' as const,
      bookingId: booking.id,
      slotStart: start.toISOString(),
    };
    const check = await checkExactSlot({
      businessId: env.businessId,
      serviceId: booking.serviceId,
      start,
      now: env.now,
      excludeBookingId: booking.id,
    });
    if (!check.ok) return takenResult(env, booking.serviceId, start, check.reason, booking.id);
    const summary = `${booking.serviceName} with ${check.slot.staffName}, ${formatSlotAt(start, tz(env))}`;
    if (!confirmed(env, want)) return propose(env, { ...want, summary });
    try {
      const updated = await rescheduleBooking({
        businessId: env.businessId,
        bookingId: booking.id,
        newStart: start,
        now: env.now,
        by: 'agent',
      });
      env.state.pending = undefined;
      env.state.offeredSlots = undefined;
      env.statusChange = 'BOOKED';
      return {
        ok: true,
        result: {
          status: 'RESCHEDULED',
          bookingId: booking.id,
          summary: `${updated.serviceName} with ${updated.staffName}, ${formatSlotAt(updated.startsAt, tz(env))}`,
        },
      };
    } catch (err) {
      if (err instanceof BookingError)
        return takenResult(env, booking.serviceId, start, err.code, booking.id);
      throw err;
    }
  },

  async cancel_booking(args, env) {
    const booking = ownBooking(env, args.bookingId);
    const summary = `${booking.serviceName} with ${booking.staffName}, ${formatSlotAt(new Date(booking.startsAt), tz(env))}`;
    const want = { action: 'CANCEL' as const, bookingId: booking.id };
    if (!confirmed(env, want)) return propose(env, { ...want, summary });
    await cancelBooking({ businessId: env.businessId, bookingId: booking.id, by: 'agent' });
    env.state.pending = undefined;
    return { ok: true, result: { status: 'CANCELLED', bookingId: booking.id, summary } };
  },

  async request_callback(args, env) {
    const [row] = await db()
      .insert(callbacks)
      .values({
        businessId: env.businessId,
        customerId: env.customerId,
        conversationId: env.conversationId,
        reason: args.reason,
        preferredTime: args.preferredTime,
        createdAt: env.now,
      })
      .returning({ id: callbacks.id });
    await db()
      .insert(notifications)
      .values({
        createdAt: env.now,
        businessId: env.businessId,
        kind: 'callback.requested',
        title: 'Callback requested',
        body: `${args.reason.slice(0, 120)} (preferred: ${args.preferredTime})`,
        link: '/callbacks',
      });
    return {
      ok: true,
      result: {
        status: 'CALLBACK_REQUESTED',
        callbackId: row!.id,
        preferredTime: args.preferredTime,
      },
    };
  },

  async escalate_to_human(args, env) {
    env.statusChange = 'NEEDS_HUMAN';
    env.handoffReason = args.reason;
    return { ok: true, result: { status: 'ESCALATED', reason: args.reason } };
  },

  async update_state(args, env) {
    if (args.intent) env.state.intent = args.intent;
    if (args.customerName) {
      env.state.customerName = args.customerName;
      await db()
        .update(customers)
        .set({ name: args.customerName })
        .where(and(eq(customers.id, env.customerId), eq(customers.businessId, env.businessId)));
    }
    return {
      ok: true,
      result: {
        status: 'OK',
        intent: env.state.intent ?? null,
        customerName: env.state.customerName ?? null,
      },
    };
  },
};

async function takenResult(
  env: ToolEnv,
  serviceId: string,
  start: Date,
  reason: string,
  excludeBookingId?: string,
): Promise<ToolOutcome> {
  const alternatives = (await alternativesNear(env, serviceId, start, excludeBookingId)).map((s) =>
    option(s, tz(env)),
  );
  env.state.offeredSlots = alternatives;
  const status = reason === 'TAKEN' || reason === 'SLOT_TAKEN' ? 'SLOT_TAKEN' : 'UNAVAILABLE';
  return { ok: true, result: { status, reason, alternatives } };
}

/** Validates the model's arguments with Zod and runs the tool. Never throws for model mistakes. */
export async function executeTool(
  name: string,
  rawArgs: unknown,
  env: ToolEnv,
): Promise<ToolOutcome> {
  if (!isToolName(name))
    return { ok: false, result: { error: 'UNKNOWN_TOOL', message: `No tool named ${name}` } };
  const parsed = TOOL_ARGS[name].safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      result: {
        error: 'INVALID_ARGUMENTS',
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
      },
    };
  }
  try {
    const handler = handlers[name] as (a: unknown, e: ToolEnv) => Promise<ToolOutcome>;
    return await handler(parsed.data, env);
  } catch (err) {
    if (err instanceof ToolFailure)
      return { ok: false, result: { error: err.code, message: err.message } };
    if (err instanceof BookingError)
      return { ok: false, result: { error: err.code, message: err.message } };
    throw err;
  }
}

/** Marks the conversation for staff and tells the owner (dashboard + email). */
export async function escalate(conversationId: string, businessId: string, reason: string) {
  await db()
    .update(conversations)
    .set({ status: 'NEEDS_HUMAN', mode: 'HUMAN', needsHumanReason: reason })
    .where(eq(conversations.id, conversationId));
  await db()
    .insert(notifications)
    .values({
      createdAt: clockNow(),
      businessId,
      kind: 'conversation.needs_human',
      title: 'Conversation needs you',
      body: reason,
      link: `/conversations/${conversationId}`,
    });
  await enqueue(
    'notify-handoff',
    { conversationId, reason },
    { jobId: `handoff-${conversationId}-${Date.now()}` },
  );
}
