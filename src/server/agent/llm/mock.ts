import { DateTime } from 'luxon';

import { parseWhen } from '../dates.js';
import type { Intent } from '../state.js';
import { contentWords, formatPrice } from '../text.js';
import type {
  AgentContext,
  ChatItem,
  LlmProvider,
  LlmRequest,
  LlmResult,
  ToolCall,
} from './types.js';

/**
 * Deterministic stand-in for a tool-calling LLM: a keyword intent classifier plus a
 * slot-filling state machine. It emits the same tool calls through the same validated
 * path as the real providers, so the demo and the scenario tests exercise the real tools.
 * Its private memory lives in `state.mock`.
 */

type Memory = {
  serviceId?: string;
  expecting?: 'service' | 'date' | 'date-confirm' | 'slot' | 'name';
  flow?: 'book' | 'reschedule';
  bookingId?: string;
  chosen?: { serviceId: string; staffId: string; slotStart: string };
  pendingWhen?: string;
  say?: string;
  ask?:
    | { kind: 'price'; serviceId: string }
    | { kind: 'price-unknown'; phrase: string }
    | { kind: 'list' };
};

const MODEL = 'mock-agent-v1';

/** A tool result as JSON; fields are read defensively. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResult = Record<string, any>;
const YES =
  /^(y|yes|yeah|yep|yup|sure|correct|ok|okay|confirm|confirmed|sounds good|perfect|that works|right|please do|do it)\b/i;
const NO = /^(n|no|nope|nah|not really|wrong|incorrect|don't|do not)\b/i;
const ORDINALS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  '1st': 1,
  '2nd': 2,
  '3rd': 3,
  '4th': 4,
  '5th': 5,
};

let callSeq = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `mock_${++callSeq}`,
  name,
  args,
});

function result(text: string, memory: Memory, toolCalls: ToolCall[] = []): LlmResult {
  return { text, toolCalls, model: MODEL, memory: memory as Record<string, unknown> };
}

function matchService(text: string, ctx: AgentContext) {
  const words = new Set(contentWords(text.replace(/hair\s+cut/gi, 'haircut')));
  let best: { s: AgentContext['services'][number]; score: number; hit: number } | null = null;
  for (const s of ctx.services) {
    const name = contentWords(s.name);
    if (!name.length) continue;
    const hit = name.filter((w) => words.has(w)).length;
    const score = hit / name.length;
    // Full matches win; among equals the more specific name ("Kids Haircut" over "Haircut").
    const better = !best || score > best.score || (score === best.score && hit > best.hit);
    if (hit > 0 && score >= 0.5 && better) best = { s, score, hit };
  }
  return best?.s ?? null;
}

function matchStaff(text: string, ctx: AgentContext) {
  const lower = text.toLowerCase();
  return (
    ctx.staff.find((s) => new RegExp(`\\b${s.name.split(' ')[0]!.toLowerCase()}\\b`).test(lower)) ??
    null
  );
}

function extractName(text: string, expecting: boolean): string | null {
  const explicit =
    /\b(?:my name is|name's|this is|i am|i'm|it's|under)\s+([a-z][a-z'-]+(?:\s+[a-z][a-z'-]+)?)/i.exec(
      text,
    );
  const raw =
    explicit?.[1] ??
    (expecting && /^[a-z][a-z'-]+(?:\s+[a-z][a-z'-]+){0,2}[.!]?$/i.test(text.trim())
      ? text.trim()
      : null);
  if (!raw) return null;
  const cleaned = raw
    .replace(/[.!]$/, '')
    .split(/\s+/)
    .filter((w) => !/^(please|thanks|thank)$/i.test(w));
  if (
    !cleaned.length ||
    cleaned.some((w) => /^(looking|interested|wondering|not|here|calling|good)$/i.test(w))
  )
    return null;
  return cleaned.map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function pickSlot(text: string, ctx: AgentContext) {
  const offered = ctx.state.offeredSlots ?? [];
  if (!offered.length) return null;
  const t = text.toLowerCase().trim();
  const num =
    /^(?:option\s*|number\s*|#)?([1-5])[).]?$/.exec(t) ??
    /\b(?:option|number|#)\s*([1-5])\b/.exec(t);
  if (num) return offered[Number(num[1]) - 1] ?? null;
  for (const [word, n] of Object.entries(ORDINALS))
    if (new RegExp(`\\b${word}\\b`).test(t)) return offered[n - 1] ?? null;
  if (/\blast\b/.test(t)) return offered.at(-1) ?? null;
  const time = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/.exec(t);
  if (time) {
    let h = Number(time[1]);
    const m = Number(time[2] ?? 0);
    if (time[3] === 'pm' && h < 12) h += 12;
    if (!time[3] && h >= 1 && h <= 7) h += 12;
    return (
      offered.find((s) => {
        const d = DateTime.fromISO(s.start, { zone: ctx.business.timezone });
        return d.hour === h && d.minute === m;
      }) ?? null
    );
  }
  return null;
}

function faqAnswer(text: string, ctx: AgentContext): string | null {
  const words = new Set(contentWords(text));
  let best: { answer: string; ratio: number; overlap: number } | null = null;
  for (const f of ctx.faqs) {
    const q = [...new Set(contentWords(f.question))];
    if (!q.length) continue;
    const overlap = q.filter((w) => words.has(w)).length;
    const ratio = overlap / q.length;
    const better = !best || ratio > best.ratio || (ratio === best.ratio && overlap > best.overlap);
    // At least half of the FAQ question's content words must appear in the message.
    if (overlap > 0 && ratio >= 0.5 && better) best = { answer: f.answer, ratio, overlap };
  }
  return best?.answer ?? null;
}

const pickBooking = (text: string, ctx: AgentContext) => {
  const service = matchService(text, ctx);
  return (
    ctx.upcomingBookings.find((b) => service && b.serviceId === service.id) ??
    ctx.upcomingBookings[0] ??
    null
  );
};

const intent = (i: Intent) => call('update_state', { intent: i });

function listSlots(slots: { label: string; staffName: string }[]) {
  return slots.map((s, i) => `${i + 1}) ${s.label} with ${s.staffName}`).join('\n');
}

/** The mock's SMS phrasings, reworded for a phone call (a real model follows the voice prompt). */
const SPOKEN: [RegExp, string][] = [
  [/\s*Reply with a number\./g, '\nWhich one would you like?'],
  [
    / We'll text you a reminder the day before\. Reply here to reschedule or cancel\./g,
    " We'll text you a confirmation and a reminder the day before.",
  ],
  [
    / Reply anytime if you'd like to book again\./g,
    " Call us anytime if you'd like to book again.",
  ],
  [/will text you here shortly/g, 'will call you back shortly'],
  [/text you here/g, 'call you back'],
];

export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock' as const;

  async next(req: LlmRequest): Promise<LlmResult> {
    const res = await this.answer(req);
    if (req.context.channel !== 'VOICE' || !res.text) return res;
    return { ...res, text: SPOKEN.reduce((t, [re, to]) => t.replace(re, to), res.text) };
  }

  private async answer(req: LlmRequest): Promise<LlmResult> {
    const ctx = req.context;
    const memory: Memory = { ...((ctx.state.mock as Memory | undefined) ?? {}) };
    let lastUser = -1;
    req.messages.forEach((m, i) => {
      if (m.role === 'user') lastUser = i;
    });
    const userText = lastUser >= 0 ? (req.messages[lastUser] as { content: string }).content : '';
    const tools = req.messages
      .slice(lastUser + 1)
      .filter((m): m is Extract<ChatItem, { role: 'tool' }> => m.role === 'tool');
    if (!tools.length) return this.decide(userText, ctx, memory);
    const last = tools.at(-1)!;
    return this.respond(last.name, JSON.parse(last.content) as ToolResult, ctx, memory);
  }

  private decide(raw: string, ctx: AgentContext, mem: Memory): LlmResult {
    const text = raw.trim();
    const t = text.toLowerCase();
    const state = ctx.state;
    const biz = ctx.business.name;
    const knownName = state.customerName ?? ctx.customer.name ?? null;

    if (
      /\b(human|real person|a person|someone real|speak (to|with)|talk (to|with)|staff member|manager|representative|operator|receptionist)\b/.test(
        t,
      )
    ) {
      return result('', {}, [
        intent('HUMAN'),
        call('escalate_to_human', { reason: 'Caller asked to talk to a person' }),
      ]);
    }
    if (/\b(call me( back)?|callback|call back|give me a call|ring me|phone me)\b/.test(t)) {
      const when = parseWhen(text, ctx.business.timezone, ctx.now);
      return result('', {}, [
        intent('CALLBACK_REQUEST'),
        call('request_callback', {
          reason: text.slice(0, 300),
          preferredTime: when?.label ?? 'as soon as possible',
        }),
      ]);
    }

    // Answers to our own questions come first.
    if (state.pending) {
      const p = state.pending;
      if (YES.test(t)) {
        if (p.action === 'BOOK') {
          return result('', mem, [
            call('create_booking', {
              serviceId: p.serviceId,
              slotStart: p.slotStart,
              staffId: p.staffId,
              customerName: knownName ?? 'Guest',
            }),
          ]);
        }
        if (p.action === 'RESCHEDULE') {
          return result('', mem, [
            call('reschedule_booking', { bookingId: p.bookingId, newSlotStart: p.slotStart }),
          ]);
        }
        return result('', mem, [call('cancel_booking', { bookingId: p.bookingId })]);
      }
      if (NO.test(t) && !pickSlot(text, ctx)) {
        if (p.action === 'CANCEL')
          return result(
            "Okay, I'll keep your booking as it is. Anything else I can help with?",
            {},
          );
        return result('No problem. What day and time would suit you better?', {
          ...mem,
          expecting: 'date',
        });
      }
    }
    if (mem.expecting === 'date-confirm' && state.when) {
      if (YES.test(t)) {
        return result('', { ...mem, expecting: 'slot' }, [
          call('check_availability', {
            serviceId: state.serviceId,
            dateFrom: state.when.from,
            dateTo: state.when.to,
            ...(state.staffId ? { staffId: state.staffId } : {}),
          }),
        ]);
      }
      if (NO.test(t))
        return result('Sorry about that. Which day did you have in mind?', {
          ...mem,
          expecting: 'date',
        });
    }
    if (mem.expecting === 'name' && mem.chosen) {
      const name = extractName(text, true);
      if (name) {
        return result('', { ...mem, expecting: undefined }, [
          call('update_state', { customerName: name }),
          call('create_booking', { ...mem.chosen, customerName: name }),
        ]);
      }
      // Not a name, and not a new question either: ask again rather than change the subject.
      if (!text.includes('?') && text.split(/\s+/).length <= 5) {
        return result("Sorry, I didn't catch that. What name should I put the booking under?", mem);
      }
    }
    if (
      mem.flow === 'book' &&
      mem.expecting === 'date' &&
      mem.serviceId &&
      !parseWhen(text, ctx.business.timezone, ctx.now)
    ) {
      if (NO.test(t)) return result('No problem! Anything else I can help with?', {});
      if (YES.test(t)) {
        return result('', { ...mem, say: 'Great! What day and time work for you?' }, [
          intent('BOOK'),
        ]);
      }
    }
    const picked = pickSlot(text, ctx);
    if (
      picked &&
      state.offeredSlots?.length &&
      (mem.expecting === 'slot' || /^\W*\d|option|first|second|third|last/.test(t))
    ) {
      if (mem.flow === 'reschedule' && mem.bookingId) {
        return result('', mem, [
          call('reschedule_booking', { bookingId: mem.bookingId, newSlotStart: picked.start }),
        ]);
      }
      const chosen = {
        serviceId: state.serviceId!,
        staffId: picked.staffId,
        slotStart: picked.start,
      };
      if (!knownName) {
        return result(`Great choice! What name should I put the booking under?`, {
          ...mem,
          expecting: 'name',
          chosen,
        });
      }
      return result('', { ...mem, chosen }, [
        call('create_booking', { ...chosen, customerName: knownName }),
      ]);
    }

    const name = extractName(text, false);
    const nameCall =
      name && name !== knownName ? [call('update_state', { customerName: name })] : [];
    const service = matchService(text, ctx);
    const staffPref = matchStaff(text, ctx);
    const when = parseWhen(text, ctx.business.timezone, ctx.now);
    const actionVerb = /\b(book|reschedul|move my|change my|cancel my|cancel the|cancel it)\b/.test(
      t,
    );

    // FAQ before intents, unless the caller is clearly asking for an action.
    const faq = actionVerb ? null : faqAnswer(text, ctx);
    if (faq) return result('', { ...mem, say: faq }, [intent('FAQ'), ...nameCall]);

    if (/\bcancel\b/.test(t)) {
      const b = pickBooking(text, ctx);
      if (!b)
        return result(
          "I couldn't find an upcoming booking for this number. Can I help with anything else?",
          {},
          [intent('CANCEL')],
        );
      return result('', { flow: undefined }, [
        intent('CANCEL'),
        call('cancel_booking', { bookingId: b.id }),
      ]);
    }
    if (/\b(reschedul\w*|move (my|the|it)|change (my|the) (appointment|booking|time))\b/.test(t)) {
      const b = pickBooking(text, ctx);
      if (!b)
        return result(
          "I couldn't find an upcoming booking for this number. Would you like to make a new one?",
          {},
          [intent('RESCHEDULE')],
        );
      const next: Memory = { flow: 'reschedule', bookingId: b.id };
      if (when) {
        return result('', { ...next, expecting: 'slot' }, [
          intent('RESCHEDULE'),
          call('check_availability', { serviceId: b.serviceId, when: text }),
        ]);
      }
      return result(
        '',
        {
          ...next,
          expecting: 'date',
          say: `Sure. What day would you like to move your ${b.serviceName} on ${b.label} to?`,
        },
        [intent('RESCHEDULE')],
      );
    }
    if (/\b(how much|price|prices|pricing|cost|costs|rates?)\b/.test(t)) {
      if (service)
        return result('', { ask: { kind: 'price', serviceId: service.id } }, [
          intent('FAQ'),
          call('get_services', {}),
        ]);
      const phrase =
        /(?:how much (?:is|are|for|does|do)|price (?:of|for)|cost (?:of|for)|costs? to get)\s+(?:an?\s+|the\s+|your\s+)?([a-z][a-z' -]{1,40}?)(?:\s+cost)?[?.!]*$/i.exec(
          text,
        )?.[1];
      if (phrase && !/^(services?|it|that|things|everything)$/i.test(phrase.trim())) {
        return result('', { ask: { kind: 'price-unknown', phrase: phrase.trim() } }, [
          intent('FAQ'),
          call('get_services', {}),
        ]);
      }
      return result('', { ask: { kind: 'list' } }, [intent('FAQ'), call('get_services', {})]);
    }

    const reschedulingDate = mem.flow === 'reschedule' && mem.expecting === 'date' && mem.bookingId;
    if (reschedulingDate && when) {
      const b = ctx.upcomingBookings.find((x) => x.id === mem.bookingId);
      if (b)
        return result('', { ...mem, expecting: 'slot' }, [
          call('check_availability', { serviceId: b.serviceId, when: text }),
        ]);
    }

    const bookingish =
      /\b(book|appointment|schedule|availab\w*|opening|openings|slot|come in|get an?|reserve|free|spot)\b/.test(
        t,
      ) ||
      service !== null ||
      (when !== null && (mem.expecting === 'date' || state.intent === 'BOOK'));
    if (bookingish || (mem.expecting === 'service' && service)) {
      const svc =
        service ?? ctx.services.find((s) => s.id === (mem.serviceId ?? state.serviceId)) ?? null;
      const whenText = when ? text : mem.pendingWhen;
      if (!svc) {
        return result(
          '',
          { flow: 'book', expecting: 'service', pendingWhen: whenText, ask: { kind: 'list' } },
          [intent('BOOK'), ...nameCall, call('get_services', {})],
        );
      }
      if (!whenText) {
        return result(
          '',
          {
            flow: 'book',
            expecting: 'date',
            serviceId: svc.id,
            say: `Sure, ${svc.name} it is! What day and time work for you?`,
          },
          [intent('BOOK'), ...nameCall],
        );
      }
      const staffId =
        staffPref && svc.staff.some((s) => s.id === staffPref.id) ? staffPref.id : undefined;
      return result('', { flow: 'book', expecting: 'slot' }, [
        intent('BOOK'),
        ...nameCall,
        call('check_availability', {
          serviceId: svc.id,
          when: whenText,
          ...(staffId ? { staffId } : {}),
        }),
      ]);
    }

    if (nameCall.length)
      return result(
        '',
        { ...mem, say: `Nice to meet you, ${name}! How can I help today?` },
        nameCall,
      );
    if (/^(hi|hello|hey|good (morning|afternoon|evening)|hiya)\b/.test(t)) {
      return result(
        `Hi! I can book an appointment, answer questions about ${biz}, or arrange a call back. What would you like to do?`,
        mem,
      );
    }
    if (/^(thanks|thank you|thx|cheers|great|awesome|perfect|ok|okay|cool)\b/.test(t)) {
      return result("You're welcome! Anything else I can help with?", mem);
    }
    return result(
      '',
      {
        ...mem,
        say: `Sorry, I'm not sure I can help with that. I can book appointments, answer questions about ${biz}, or have someone call you back.`,
      },
      [intent('OTHER')],
    );
  }

  private respond(tool: string, r: ToolResult, ctx: AgentContext, mem: Memory): LlmResult {
    const biz = ctx.business.name;
    if (r.ok === false) {
      return result("Sorry, I couldn't do that. Could you tell me again what you'd like?", {
        ...mem,
        chosen: undefined,
      });
    }
    switch (tool) {
      case 'update_state':
        return result(mem.say ?? 'How can I help?', { ...mem, say: undefined });
      case 'get_services': {
        const list =
          (r.services as { id: string; name: string; price: string; durationMin: number }[]) ?? [];
        const names = list.map((s) => `${s.name} (${s.price})`).join(', ');
        const ask = mem.ask;
        const next = { ...mem, ask: undefined };
        if (ask?.kind === 'price') {
          const s = list.find((x) => x.id === ask.serviceId);
          if (s)
            return result(
              `A ${s.name} is ${s.price} and takes about ${s.durationMin} minutes. Would you like to book one?`,
              { flow: 'book', expecting: 'date', serviceId: s.id },
            );
        }
        if (ask?.kind === 'price-unknown') {
          return result(
            `I don't have a price for "${ask.phrase}" in our information. We offer: ${names}. Want me to have someone from ${biz} call you back about it?`,
            next,
          );
        }
        return result(`We offer: ${names}. Which would you like?`, next);
      }
      case 'check_availability': {
        if (r.error === 'DATE_NOT_UNDERSTOOD') {
          return result(
            'Sorry, I didn\'t catch the date. What day works for you (e.g. "Friday after 2")?',
            { ...mem, expecting: 'date' },
          );
        }
        if (r.needsConfirmation)
          return result(`Just to check: do you mean ${r.interpreted}?`, {
            ...mem,
            expecting: 'date-confirm',
          });
        const slots = (r.slots as { label: string; staffName: string }[]) ?? [];
        const next = { ...mem, expecting: 'slot' as const, pendingWhen: undefined };
        if (r.requestedAvailable === false && slots.length) {
          return result(
            `Sorry, ${r.requested} is taken. Closest openings:\n${listSlots(slots)}\nReply with a number.`,
            next,
          );
        }
        if (slots.length)
          return result(
            `Here's what I have for ${r.interpreted}:\n${listSlots(slots)}\nReply with a number.`,
            next,
          );
        const later = (r.nextAvailable as { label: string; staffName: string }[]) ?? [];
        if (later.length) {
          return result(
            `Nothing is free ${r.interpreted}. The next openings are:\n${listSlots(later)}\nReply with a number.`,
            next,
          );
        }
        return result(
          `I couldn't find an opening in the next two weeks. Want me to have someone from ${biz} call you back?`,
          { ...mem, expecting: undefined },
        );
      }
      case 'create_booking':
      case 'reschedule_booking':
      case 'cancel_booking': {
        const verb =
          tool === 'create_booking'
            ? ''
            : tool === 'reschedule_booking'
              ? 'Move your booking to '
              : 'Cancel your ';
        if (r.status === 'NEEDS_CONFIRMATION') return result(`${verb}${r.summary}, correct?`, mem);
        if (r.status === 'BOOKED') {
          return result(
            `You're booked! ${r.summary}. We'll text you a reminder the day before. Reply here to reschedule or cancel.`,
            {},
          );
        }
        if (r.status === 'RESCHEDULED')
          return result(`Done! Your booking is now ${r.summary}. See you then.`, {});
        if (r.status === 'CANCELLED')
          return result(
            `Your ${r.summary} is cancelled. Reply anytime if you'd like to book again.`,
            {},
          );
        const alternatives = (r.alternatives as { label: string; staffName: string }[]) ?? [];
        if (alternatives.length) {
          return result(
            `Sorry, that time was just taken. Other options:\n${listSlots(alternatives)}\nReply with a number.`,
            {
              ...mem,
              expecting: 'slot',
            },
          );
        }
        return result('Sorry, that time is no longer available. What other day works for you?', {
          ...mem,
          expecting: 'date',
        });
      }
      case 'request_callback':
        return result(
          `Got it. Someone from ${biz} will call you back ${r.preferredTime === 'as soon as possible' ? 'as soon as possible' : `around ${r.preferredTime}`}.`,
          {},
        );
      case 'escalate_to_human':
        return result(
          "I've passed this to our team. A member of staff will text you here shortly.",
          {},
        );
      default:
        return result('How else can I help?', mem);
    }
  }
}

export { formatPrice };
