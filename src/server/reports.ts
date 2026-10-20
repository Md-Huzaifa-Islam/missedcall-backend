import { and, count, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { DateTime } from 'luxon';

import { config } from '../config.js';
import { db } from '../db/client.js';
import {
  bookings,
  businesses,
  callbacks,
  calls,
  conversations,
  customers,
  dailySummaries,
  messages,
  users,
} from '../db/schema.js';
import { maskPhone } from '../lib/phone.js';
import { button, layout, link, list, p, table } from './emails.js';
import { email } from './providers/email.js';
import { formatPrice } from './agent/text.js';
import { now as clockNow } from '../lib/clock.js';

export interface Kpis {
  rangeDays: number;
  missedCalls: number;
  conversationsStarted: number;
  /** Share of conversations where the caller replied at least once. */
  responseRate: number;
  bookingsRecovered: number;
  recoveredRevenueCents: number;
  avgFirstResponseMs: number | null;
}

/** Dashboard KPIs for the last `days` days (spec §4.4). */
export async function kpis(businessId: string, days: number, now = clockNow()): Promise<Kpis> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const [callStats] = await db()
    .select({ n: count(), avg: sql<string | null>`avg(${calls.firstResponseMs})` })
    .from(calls)
    .where(and(eq(calls.businessId, businessId), gte(calls.createdAt, since)));
  const [convs] = await db()
    .select({
      n: count(),
      replied: sql<number>`count(*) filter (where ${conversations.lastInboundAt} is not null)`,
    })
    .from(conversations)
    .where(and(eq(conversations.businessId, businessId), gte(conversations.createdAt, since)));
  const [booked] = await db()
    .select({ n: count(), revenue: sql<string>`coalesce(sum(${bookings.priceCents}), 0)` })
    .from(bookings)
    .where(
      and(
        eq(bookings.businessId, businessId),
        eq(bookings.source, 'AI'),
        inArray(bookings.status, ['CONFIRMED', 'COMPLETED']),
        gte(bookings.createdAt, since),
      ),
    );
  const started = convs?.n ?? 0;
  return {
    rangeDays: days,
    missedCalls: callStats?.n ?? 0,
    conversationsStarted: started,
    responseRate: started ? Number(convs!.replied) / started : 0,
    bookingsRecovered: booked?.n ?? 0,
    recoveredRevenueCents: Number(booked?.revenue ?? 0),
    avgFirstResponseMs: callStats?.avg == null ? null : Math.round(Number(callStats.avg)),
  };
}

/** Daily counts for the dashboard chart. */
export async function dailySeries(
  businessId: string,
  days: number,
  timezone: string,
  now = clockNow(),
) {
  const since = DateTime.fromJSDate(now, { zone: timezone })
    .startOf('day')
    .minus({ days: days - 1 });
  const day = (col: unknown) => sql<string>`to_char(${col} at time zone ${timezone}, 'YYYY-MM-DD')`;
  const callRows = await db()
    .select({ d: day(calls.createdAt), n: count() })
    .from(calls)
    .where(and(eq(calls.businessId, businessId), gte(calls.createdAt, since.toJSDate())))
    .groupBy(sql`1`);
  const bookingRows = await db()
    .select({ d: day(bookings.createdAt), n: count() })
    .from(bookings)
    .where(
      and(
        eq(bookings.businessId, businessId),
        eq(bookings.source, 'AI'),
        gte(bookings.createdAt, since.toJSDate()),
      ),
    )
    .groupBy(sql`1`);
  return Array.from({ length: days }, (_, i) => {
    const d = since.plus({ days: i }).toISODate()!;
    return {
      date: d,
      missedCalls: callRows.find((r) => r.d === d)?.n ?? 0,
      bookings: bookingRows.find((r) => r.d === d)?.n ?? 0,
    };
  });
}

export interface SummaryPayload {
  businessName: string;
  localDate: string;
  missedCalls: number;
  bookingsMade: number;
  bookedRevenueCents: number;
  callbacksRequested: number;
  unresolved: { conversationId: string; customer: string; status: string; lastMessageAt: string }[];
}

export async function computeDailySummary(
  businessId: string,
  localDate: string,
): Promise<SummaryPayload> {
  const [business] = await db().select().from(businesses).where(eq(businesses.id, businessId));
  if (!business) throw new Error('Business not found');
  const start = DateTime.fromISO(localDate, { zone: business.timezone }).startOf('day');
  const range = (col: Parameters<typeof gte>[0]) =>
    and(gte(col, start.toJSDate()), lt(col, start.plus({ days: 1 }).toJSDate()));
  const [missed] = await db()
    .select({ n: count() })
    .from(calls)
    .where(and(eq(calls.businessId, businessId), range(calls.createdAt)));
  const [made] = await db()
    .select({ n: count(), revenue: sql<string>`coalesce(sum(${bookings.priceCents}), 0)` })
    .from(bookings)
    .where(
      and(
        eq(bookings.businessId, businessId),
        eq(bookings.source, 'AI'),
        range(bookings.createdAt),
      ),
    );
  const [cb] = await db()
    .select({ n: count() })
    .from(callbacks)
    .where(and(eq(callbacks.businessId, businessId), range(callbacks.createdAt)));
  // Unresolved: needs a human, or the caller's last message is still unanswered.
  const unresolvedRows = await db()
    .select({
      id: conversations.id,
      phone: customers.phone,
      name: customers.name,
      status: conversations.status,
      last: conversations.lastMessageAt,
    })
    .from(conversations)
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(
      and(
        eq(conversations.businessId, businessId),
        sql`(${conversations.status} = 'NEEDS_HUMAN' or (${conversations.status} = 'ACTIVE' and ${conversations.lastInboundAt} is not null and not exists (
          select 1 from ${messages} m where m.conversation_id = ${conversations.id} and m.direction = 'OUT' and m.created_at > ${conversations.lastInboundAt})))`,
        isNotNull(conversations.lastMessageAt),
      ),
    )
    .orderBy(conversations.lastMessageAt)
    .limit(50);
  return {
    businessName: business.name,
    localDate,
    missedCalls: missed?.n ?? 0,
    bookingsMade: made?.n ?? 0,
    bookedRevenueCents: Number(made?.revenue ?? 0),
    callbacksRequested: cb?.n ?? 0,
    unresolved: unresolvedRows.map((r) => ({
      conversationId: r.id,
      customer: r.name ?? maskPhone(r.phone),
      status: r.status,
      lastMessageAt: r.last.toISOString(),
    })),
  };
}

export function summaryEmail(s: SummaryPayload) {
  const app = config().APP_URL;
  const rows: [string, string][] = [
    ['Missed calls', String(s.missedCalls)],
    ['Bookings made by the assistant', String(s.bookingsMade)],
    ['Booked value', formatPrice(s.bookedRevenueCents)],
    ['Callbacks requested', String(s.callbacksRequested)],
    ['Unresolved conversations', String(s.unresolved.length)],
  ];
  const unresolved = s.unresolved.length
    ? list(
        s.unresolved.map(
          (u) =>
            `${link(`${app}/conversations/${u.conversationId}`, u.customer)} (${u.status === 'NEEDS_HUMAN' ? 'needs you' : 'awaiting reply'})`,
        ),
      )
    : p('Nothing is waiting on you. 🎉');
  const html = layout(
    `${s.businessName}: your day, ${s.localDate}`,
    `${table(rows)}<h2 style="font-size:16px;margin:16px 0 8px">Unresolved</h2>${unresolved}${button(`${app}/reports`, 'Open reports')}`,
  );
  const text = [
    `${s.businessName}: daily summary for ${s.localDate}`,
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    'Unresolved:',
    ...(s.unresolved.length
      ? s.unresolved.map((u) => `- ${u.customer}: ${app}/conversations/${u.conversationId}`)
      : ['- none']),
  ].join('\n');
  return {
    subject: `Daily summary ${s.localDate}: ${s.bookingsMade} bookings from ${s.missedCalls} missed calls`,
    html,
    text,
  };
}

export async function ownerEmail(businessId: string): Promise<string | null> {
  const [row] = await db()
    .select({ notify: businesses.notifyEmail, owner: users.email })
    .from(businesses)
    .leftJoin(users, eq(users.id, businesses.ownerUserId))
    .where(eq(businesses.id, businessId));
  return row?.notify ?? row?.owner ?? null;
}

/**
 * Sends today's summary to every business whose local clock passed the summary hour and
 * hasn't had one yet. The unique (business, local date) row makes it exactly-once even with
 * several workers ticking.
 */
export async function runSummaryTick(now = clockNow()): Promise<number> {
  const hour = config().DAILY_SUMMARY_HOUR;
  const all = await db()
    .select({ id: businesses.id, timezone: businesses.timezone })
    .from(businesses);
  let sent = 0;
  for (const b of all) {
    const local = DateTime.fromJSDate(now, { zone: b.timezone });
    if (local.hour < hour) continue;
    if (await sendDailySummary(b.id, local.toISODate()!)) sent++;
  }
  return sent;
}

export async function sendDailySummary(businessId: string, localDate: string): Promise<boolean> {
  const payload = await computeDailySummary(businessId, localDate);
  const to = await ownerEmail(businessId);
  const [row] = await db()
    .insert(dailySummaries)
    .values({ businessId, localDate, payload, emailedTo: to, sentAt: clockNow() })
    .onConflictDoNothing({ target: [dailySummaries.businessId, dailySummaries.localDate] })
    .returning({ id: dailySummaries.id });
  if (!row) return false;
  if (to) await email().send({ to, ...summaryEmail(payload), tag: 'daily-summary' });
  return true;
}
