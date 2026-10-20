import { and, eq, lt, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';

import { hashPassword } from '../app/auth.js';
import { closeDb, db } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import {
  bookings,
  businesses,
  calls,
  conversations,
  customers,
  faqs,
  openingHours,
  services,
  serviceStaff,
  staff,
  staffHours,
  users,
} from '../db/schema.js';
import { now, setClock } from '../lib/clock.js';
import { mockSid } from '../lib/ids.js';
import { closeRedis } from '../lib/redis.js';
import { createBooking } from '../server/bookings.js';
import {
  DEFAULT_GREETING,
  handBack,
  handleInboundSms,
  handleMissedCall,
  sendFollowUp,
  sendMessage,
} from '../server/conversations.js';
import { runJob } from '../server/jobs.js';
import { setJobSink, type JobName } from '../server/queue.js';
import { sendDailySummary } from '../server/reports.js';
import {
  BUSINESSES,
  CALLBACK_REASONS,
  DEMO_PASSWORD,
  FIRST_NAMES,
  HUMAN_ASKS,
  LAST_NAMES,
  type SeedBusiness,
} from './data.js';

/**
 * `pnpm seed`: two demo businesses and 30 days of history. Every seeded conversation is
 * replayed through the real pipeline (missed call → greeting → mock agent → validated tools
 * → bookings) with the application clock moved to the time it happened, so KPIs, agent
 * steps and the calendar are genuine products of the code, not hand-written rows.
 */

// Deterministic randomness (mulberry32), so every seed run produces the same demo.
let state = 20261021;
const rand = () => {
  state |= 0;
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const between = (a: number, b: number) => a + Math.floor(rand() * (b - a + 1));

// The seed clock starts at the event's time and then runs at real speed, so durations it
// records (e.g. first-response time) are real processing times. Reads are strictly increasing.
let cursor = new Date();
function at(t: Date) {
  const base = t.getTime();
  const started = performance.now();
  cursor = t;
  setClock(() => {
    const next = Math.max(base + Math.round(performance.now() - started), cursor.getTime() + 1);
    cursor = new Date(next);
    return cursor;
  });
}
const advance = (ms: number) => at(new Date(cursor.getTime() + ms));

const TABLES = [
  'agent_steps',
  'messages',
  'bookings',
  'callbacks',
  'calls',
  'conversations',
  'customers',
  'faqs',
  'service_staff',
  'services',
  'staff_hours',
  'staff',
  'opening_hours',
  'notifications',
  'daily_summaries',
  'calendar_connections',
  'dev_messages',
  'dev_emails',
  'users',
  'businesses',
];

interface Biz {
  def: SeedBusiness;
  id: string;
  serviceIds: Map<string, string>;
  staffIds: Map<string, string>;
}

async function createBusiness(def: SeedBusiness): Promise<Biz> {
  const [owner] = await db()
    .insert(users)
    .values({
      email: def.owner.email,
      name: def.owner.name,
      passwordHash: await hashPassword(DEMO_PASSWORD),
      createdAt: now(),
    })
    .returning();
  const [b] = await db()
    .insert(businesses)
    .values({
      name: def.name,
      type: def.type,
      timezone: def.timezone,
      phoneNumber: def.phoneNumber,
      address: def.address,
      tone: def.tone,
      about: def.about,
      greetingTemplate: DEFAULT_GREETING,
      ownerUserId: owner!.id,
      onboardedAt: now(),
      createdAt: now(),
    })
    .returning();
  await db().update(users).set({ businessId: b!.id }).where(eq(users.id, owner!.id));
  await db()
    .insert(openingHours)
    .values(def.hours.map((h) => ({ ...h, businessId: b!.id })));
  const staffIds = new Map<string, string>();
  for (const s of def.staff) {
    const [row] = await db()
      .insert(staff)
      .values({ businessId: b!.id, name: s.name, createdAt: now() })
      .returning();
    staffIds.set(s.name, row!.id);
    await db()
      .insert(staffHours)
      .values(s.hours.map((h) => ({ ...h, staffId: row!.id })));
  }
  const serviceIds = new Map<string, string>();
  for (const s of def.services) {
    const [row] = await db()
      .insert(services)
      .values({
        businessId: b!.id,
        name: s.name,
        durationMin: s.durationMin,
        priceCents: s.priceCents,
        bufferMin: s.bufferMin,
        createdAt: now(),
      })
      .returning();
    serviceIds.set(s.name, row!.id);
    await db()
      .insert(serviceStaff)
      .values(s.staff.map((n) => ({ serviceId: row!.id, staffId: staffIds.get(n)! })));
  }
  await db()
    .insert(faqs)
    .values(def.faqs.map((f) => ({ ...f, businessId: b!.id, createdAt: now() })));
  return { def, id: b!.id, serviceIds, staffIds };
}

/** Immediate jobs run inline at the current (seed) time; scheduled ones are dropped. */
const RUN_INLINE: JobName[] = ['greeting', 'agent-reply'];
const pending: { name: JobName; data: unknown }[] = [];
async function drain() {
  while (pending.length) {
    const job = pending.shift()!;
    await runJob(job.name, job.data as never);
  }
}

let phoneSeq = 0;
const newPhone = () => `+1555${String(2000000 + ++phoneSeq * 7919).slice(-7)}`;

async function lastReply(biz: Biz, phone: string): Promise<string> {
  const rows = await db().execute<{ body: string }>(sql`
    select m.body from messages m join conversations c on c.id = m.conversation_id join customers cu on cu.id = c.customer_id
    where cu.phone = ${phone} and cu.business_id = ${biz.id} and m.direction = 'OUT' order by m.created_at desc limit 1`);
  return rows.rows[0]?.body ?? '';
}

async function text(biz: Biz, phone: string, body: string) {
  advance(between(25, 240) * 1000); // the caller takes a moment to type
  await handleInboundSms({ to: biz.def.phoneNumber, from: phone, body, sid: mockSid('SM') });
  await drain();
  return lastReply(biz, phone);
}

/** Open days 1–5 days ahead of the seed clock, as the caller would say them. */
function whenPhrase(biz: Biz): string {
  const local = DateTime.fromJSDate(cursor, { zone: biz.def.timezone });
  const open = new Set(biz.def.hours.map((h) => h.weekday));
  const tomorrow = local.plus({ days: 1 });
  const options: string[] = [];
  if (open.has(tomorrow.weekday))
    options.push('tomorrow after 2', 'tomorrow morning', 'tomorrow afternoon');
  for (let d = 2; d <= 5; d++) {
    const day = local.plus({ days: d });
    if (!open.has(day.weekday)) continue;
    const name = day.toFormat('cccc');
    options.push(`${name} afternoon`, `${name} at 11am`, `${name} morning`, `${name} after 3`);
  }
  return pick(options);
}

/**
 * A caller who answers whatever the assistant asks, like a person would: picks an offered
 * time, gives a name, confirms.
 */
async function converse(
  biz: Biz,
  phone: string,
  opening: string,
  name: string,
  opts: { thanks?: boolean } = {},
) {
  let reply = await text(biz, phone, opening);
  for (let i = 0; i < 8; i++) {
    if (/Reply with a number/.test(reply)) {
      const count = (reply.match(/^\d\)/gm) ?? []).length || 1;
      reply = await text(biz, phone, String(between(1, Math.min(count, 3))));
    } else if (/What name should I put/.test(reply)) {
      reply = await text(biz, phone, name);
    } else if (/correct\?$/.test(reply)) {
      reply = await text(biz, phone, pick(['Yes', 'yes please', 'Yep', 'Correct']));
    } else if (/^Just to check/.test(reply)) {
      reply = await text(biz, phone, 'Yes');
    } else if (/What day|which day did you have in mind|didn't catch the date/i.test(reply)) {
      reply = await text(biz, phone, whenPhrase(biz));
    } else if (/Would you like to book one\?$/.test(reply)) {
      reply = await text(biz, phone, `Yes, ${whenPhrase(biz)} please`);
    } else {
      break;
    }
  }
  if (opts.thanks && rand() < 0.5)
    await text(biz, phone, pick(['Thanks!', 'Thank you', 'Great, thanks']));
}

async function missedCall(biz: Biz, phone: string) {
  await handleMissedCall({
    businessNumber: biz.def.phoneNumber,
    callerNumber: phone,
    callSid: mockSid('CA'),
    status: pick(['no-answer', 'no-answer', 'busy']),
  });
  await drain();
}

type Kind = keyof SeedBusiness['mix'];
interface Event {
  biz: Biz;
  kind: Kind;
  at: Date;
}

/** A missed-call time on an open day, during opening hours, within the last 30 days. */
function eventTime(biz: Biz, realNow: DateTime): Date {
  for (;;) {
    const day = realNow
      .setZone(biz.def.timezone)
      .minus({ days: Math.floor(Math.pow(rand(), 1.3) * 30) })
      .startOf('day');
    const hours = biz.def.hours.find((h) => h.weekday === day.weekday);
    if (!hours) continue;
    const [oh, om] = hours.open.split(':').map(Number);
    const [ch] = hours.close.split(':').map(Number);
    const t = day
      .set({ hour: oh!, minute: om! })
      .plus({ minutes: between(0, (ch! - oh!) * 60 - 30) });
    if (t < realNow.minus({ minutes: 45 })) return t.toJSDate();
  }
}

async function main() {
  const realNow = DateTime.now();
  console.log('Applying migrations and resetting demo data...');
  await runMigrations();
  await db().execute(sql.raw(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`));
  setJobSink((name, data) => {
    if (RUN_INLINE.includes(name)) pending.push({ name, data });
  });

  at(realNow.minus({ days: 45 }).toJSDate());
  const bizs = [];
  for (const def of BUSINESSES) bizs.push(await createBusiness(def));

  // Staff-entered bookings (walk-ins, phone bookings) so the calendar isn't only AI bookings.
  for (const biz of bizs) {
    for (let i = 0; i < (biz.def.key === 'glow' ? 14 : 8); i++) {
      at(realNow.minus({ days: between(1, 28) }).toJSDate());
      const svc = pick(biz.def.services);
      const local = DateTime.fromJSDate(cursor, { zone: biz.def.timezone }).plus({
        days: between(1, 9),
      });
      const phone = newPhone();
      const [customer] = await db()
        .insert(customers)
        .values({
          businessId: biz.id,
          phone,
          name: `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`,
          createdAt: now(),
        })
        .returning();
      for (let attempt = 0; attempt < 6; attempt++) {
        const start = local.set({
          hour: between(9, 15),
          minute: pick([0, 15, 30, 45]),
          second: 0,
          millisecond: 0,
        });
        const created = await createBooking({
          businessId: biz.id,
          customerId: customer!.id,
          serviceId: biz.serviceIds.get(svc.name)!,
          staffId: biz.staffIds.get(pick(svc.staff))!,
          start: start.toJSDate(),
          customerName: customer!.name!,
          source: 'MANUAL',
          now: cursor,
        }).catch(() => null);
        if (created) break;
      }
    }
  }

  const events: Event[] = bizs.flatMap((biz) =>
    (Object.entries(biz.def.mix) as [Kind, number][]).flatMap(([kind, n]) =>
      Array.from({ length: n }, () => ({ biz, kind, at: eventTime(biz, realNow) })),
    ),
  );
  // Reschedules and cancellations need an earlier booking, so they come late in the month.
  for (const e of events) {
    if (e.kind === 'reschedule' || e.kind === 'cancel')
      e.at = realNow.minus({ hours: between(5, 30) }).toJSDate();
  }
  events.sort((a, b) => a.at.getTime() - b.at.getTime());

  const repeatCallers = new Set<number>();
  while (repeatCallers.size < 30) repeatCallers.add(between(0, events.length - 1));
  const bookers: { biz: Biz; phone: string; name: string }[] = [];

  console.log(`Replaying ${events.length} conversations through the pipeline...`);
  for (const [i, e] of events.entries()) {
    at(e.at);
    const { biz } = e;
    const name = `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`;
    let phone = newPhone();
    if (e.kind === 'reschedule' || e.kind === 'cancel') {
      const prior = bookers.filter((b) => b.biz === biz).reverse();
      const withFuture = [];
      for (const p of prior) {
        const [c] = await db()
          .select()
          .from(customers)
          .where(and(eq(customers.businessId, biz.id), eq(customers.phone, p.phone)));
        const [future] = await db()
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              eq(bookings.customerId, c!.id),
              eq(bookings.status, 'CONFIRMED'),
              sql`${bookings.startsAt} > ${cursor}`,
            ),
          );
        if (future) withFuture.push(p);
      }
      if (!withFuture.length) continue;
      phone = withFuture[0]!.phone;
    }

    await missedCall(biz, phone);
    if (repeatCallers.has(i)) {
      advance(between(2, 12) * 60_000); // called again before reading the text
      await missedCall(biz, phone);
    }

    switch (e.kind) {
      case 'book': {
        const svc = pick(biz.def.services);
        const opening = pick([
          `Hi, can I book ${svc.phrase} ${whenPhrase(biz)}?`,
          `Do you have availability for ${svc.phrase} ${whenPhrase(biz)}?`,
          `I'd like to book ${svc.phrase}`,
          `Hi! Looking for ${svc.phrase} ${whenPhrase(biz)}`,
        ]);
        await converse(biz, phone, opening, name, { thanks: true });
        bookers.push({ biz, phone, name });
        break;
      }
      case 'priceThenBook': {
        const svc = pick(biz.def.services);
        await converse(biz, phone, `How much is ${svc.phrase.replace(/,.*$/, '')}?`, name, {
          thanks: true,
        });
        bookers.push({ biz, phone, name });
        break;
      }
      case 'faq':
        await text(biz, phone, pick(biz.def.faqQuestions));
        if (rand() < 0.6)
          await text(biz, phone, pick(['Thanks!', 'Great, thank you', 'Perfect, thanks']));
        break;
      case 'callback':
        await text(
          biz,
          phone,
          `Could you call me back ${pick(['tomorrow morning', 'this afternoon', 'tomorrow after 4', 'later today'])}? It's about ${pick(CALLBACK_REASONS)}.`,
        );
        break;
      case 'human': {
        await text(biz, phone, pick(HUMAN_ASKS));
        if (rand() < 0.67) {
          // The owner picks it up a while later, sorts it out and hands back to the AI.
          advance(between(10, 90) * 60_000);
          const [conv] = await db()
            .select({ id: conversations.id })
            .from(conversations)
            .innerJoin(customers, eq(customers.id, conversations.customerId))
            .where(and(eq(customers.phone, phone), eq(customers.businessId, biz.id)));
          await sendMessage(
            conv!.id,
            `Hi, this is ${biz.def.owner.name.split(' ').at(-1)} from ${biz.def.name}. Happy to help, I'll give you a call in 5 minutes.`,
            'HUMAN',
          );
          advance(between(1, 5) * 60_000);
          await text(biz, phone, 'Great, thank you!');
          await handBack(conv!.id, biz.id);
          await db()
            .update(conversations)
            .set({ status: 'CLOSED' })
            .where(eq(conversations.id, conv!.id));
        }
        break;
      }
      case 'noReply': {
        const [conv] = await db()
          .select({ id: conversations.id })
          .from(conversations)
          .innerJoin(customers, eq(customers.id, conversations.customerId))
          .where(and(eq(customers.phone, phone), eq(customers.businessId, biz.id)));
        const greeting = await db().execute<{ id: string }>(
          sql`select id from messages where conversation_id = ${conv!.id} order by created_at limit 1`,
        );
        advance(30 * 60_000);
        await sendFollowUp(conv!.id, greeting.rows[0]!.id);
        break;
      }
      case 'stop':
        await text(biz, phone, 'STOP');
        break;
      case 'reschedule': {
        const svc = await db().execute<{ name: string }>(sql`
          select s.name from bookings b join services s on s.id = b.service_id join customers c on c.id = b.customer_id
          where c.phone = ${phone} and b.status = 'CONFIRMED' order by b.starts_at limit 1`);
        await converse(
          biz,
          phone,
          `Hi, I need to reschedule my ${svc.rows[0]?.name.toLowerCase() ?? 'appointment'}`,
          name,
        );
        break;
      }
      case 'cancel':
        await converse(biz, phone, 'Hi, I need to cancel my appointment, sorry', name);
        break;
    }
  }

  // Appointments that already happened are completed.
  setClock(undefined);
  await db()
    .update(bookings)
    .set({ status: 'COMPLETED' })
    .where(and(eq(bookings.status, 'CONFIRMED'), lt(bookings.startsAt, new Date())));

  // Daily summaries for the past week, sent at 7 PM local.
  for (const biz of bizs) {
    for (let d = 7; d >= 1; d--) {
      const day = realNow.setZone(biz.def.timezone).minus({ days: d });
      at(day.set({ hour: 19, minute: 0 }).toJSDate());
      await sendDailySummary(biz.id, day.toISODate()!);
    }
  }
  setClock(undefined);
  setJobSink(undefined);

  // Real numbers for the README / case study.
  for (const biz of bizs) {
    const [c] = await db()
      .select({ n: sql<number>`count(*)::int` })
      .from(calls)
      .where(eq(calls.businessId, biz.id));
    const [cv] = await db()
      .select({ n: sql<number>`count(*)::int` })
      .from(conversations)
      .where(eq(conversations.businessId, biz.id));
    const [b] = await db()
      .select({
        n: sql<number>`count(*)::int`,
        revenue: sql<number>`coalesce(sum(price_cents),0)::int`,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.businessId, biz.id),
          eq(bookings.source, 'AI'),
          sql`${bookings.status} <> 'CANCELLED'`,
        ),
      );
    console.log(
      `${biz.def.name}: ${c!.n} missed calls, ${cv!.n} conversations, ${b!.n} AI bookings ($${(b!.revenue / 100).toFixed(0)})`,
    );
  }
  const [totals] = await db()
    .execute<{ calls: number; convs: number; booked: number; revenue: number; avg_ms: number }>(
      sql`
    select (select count(*)::int from calls) calls, (select count(*)::int from conversations) convs,
      (select count(*)::int from bookings where source = 'AI' and status <> 'CANCELLED') booked,
      (select coalesce(sum(price_cents),0)::int from bookings where source = 'AI' and status <> 'CANCELLED') revenue,
      (select round(avg(first_response_ms))::int from calls where first_response_ms is not null) avg_ms`,
    )
    .then((r) => r.rows);
  console.log(
    `Total: ${totals!.calls} missed calls → ${totals!.convs} conversations → ${totals!.booked} AI bookings ($${(totals!.revenue / 100).toFixed(0)}); avg first response ${totals!.avg_ms} ms`,
  );
  console.log(`Logins: ${BUSINESSES.map((b) => b.owner.email).join(', ')} / ${DEMO_PASSWORD}`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeRedis();
    await closeDb();
  });
