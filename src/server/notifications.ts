import { and, desc, eq } from 'drizzle-orm';

import { config } from '../config.js';
import { db } from '../db/client.js';
import { bookings, businesses, conversations, customers, services, staff } from '../db/schema.js';
import { maskPhone } from '../lib/phone.js';
import { formatSlotAt } from './availability/engine.js';
import { calendarFor } from './providers/calendar.js';
import { email } from './providers/email.js';
import { sendMessage } from './conversations.js';
import { button, layout, p, table } from './emails.js';
import { ownerEmail } from './reports.js';
import { formatPrice } from './agent/text.js';
import { now as clockNow } from '../lib/clock.js';

async function bookingDetails(bookingId: string) {
  const [row] = await db()
    .select({
      booking: bookings,
      service: services.name,
      staff: staff.name,
      business: businesses,
      phone: customers.phone,
    })
    .from(bookings)
    .innerJoin(services, eq(services.id, bookings.serviceId))
    .innerJoin(staff, eq(staff.id, bookings.staffId))
    .innerJoin(businesses, eq(businesses.id, bookings.businessId))
    .innerJoin(customers, eq(customers.id, bookings.customerId))
    .where(eq(bookings.id, bookingId));
  return row ?? null;
}

/** The customer's latest conversation with the business, or a new one (for reminders/staff edits). */
async function conversationFor(businessId: string, customerId: string, preferred: string | null) {
  if (preferred) return preferred;
  const [c] = await db()
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.businessId, businessId), eq(conversations.customerId, customerId)))
    .orderBy(desc(conversations.lastMessageAt))
    .limit(1);
  if (c) return c.id;
  const [created] = await db()
    .insert(conversations)
    .values({ businessId, customerId, status: 'BOOKED' })
    .returning({ id: conversations.id });
  return created!.id;
}

export async function notifyBooking(
  bookingId: string,
  event: 'created' | 'rescheduled' | 'cancelled',
  by: 'agent' | 'staff',
) {
  const d = await bookingDetails(bookingId);
  if (!d) return;
  const when = formatSlotAt(d.booking.startsAt, d.business.timezone);
  const to = await ownerEmail(d.business.id);
  const verb = {
    created: 'New booking',
    rescheduled: 'Booking rescheduled',
    cancelled: 'Booking cancelled',
  }[event];
  if (to) {
    const rows: [string, string][] = [
      ['Customer', `${d.booking.customerName} (${maskPhone(d.phone)})`],
      ['Service', d.service],
      ['With', d.staff],
      ['When', when],
      ['Price', formatPrice(d.booking.priceCents)],
      ['Booked by', by === 'agent' ? 'AI assistant' : 'Staff'],
    ];
    await email().send({
      to,
      subject: `${verb}: ${d.service}, ${when}`,
      html: layout(
        verb,
        `${table(rows)}${button(`${config().APP_URL}/calendar?booking=${bookingId}`, 'Open calendar')}`,
      ),
      text: `${verb}\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}`,
      tag: 'booking',
    });
  }
  // Changes made by staff are texted to the customer; the agent already told them in the chat.
  if (by === 'staff') {
    const conversationId = await conversationFor(
      d.business.id,
      d.booking.customerId,
      d.booking.conversationId,
    );
    const text =
      event === 'cancelled'
        ? `${d.business.name}: your ${d.service} on ${when} has been cancelled. Reply here to book a new time.`
        : `${d.business.name}: you're booked for ${d.service} with ${d.staff}, ${when}. Reply here if you need to change it.`;
    await sendMessage(conversationId, text, 'SYSTEM');
  }
}

export async function sendReminder(bookingId: string, startsAt: string) {
  const d = await bookingDetails(bookingId);
  if (!d || d.booking.status !== 'CONFIRMED' || d.booking.reminderSentAt) return;
  if (d.booking.startsAt.toISOString() !== new Date(startsAt).toISOString()) return; // rescheduled since
  const conversationId = await conversationFor(
    d.business.id,
    d.booking.customerId,
    d.booking.conversationId,
  );
  const when = formatSlotAt(d.booking.startsAt, d.business.timezone);
  const sent = await sendMessage(
    conversationId,
    `Reminder from ${d.business.name}: your ${d.service} with ${d.staff} is tomorrow, ${when}. Reply here if you need to reschedule or cancel.`,
    'SYSTEM',
  );
  if (sent)
    await db()
      .update(bookings)
      .set({ reminderSentAt: clockNow() })
      .where(eq(bookings.id, bookingId));
}

export async function syncCalendar(
  bookingId: string,
  event: 'created' | 'rescheduled' | 'cancelled',
) {
  const d = await bookingDetails(bookingId);
  if (!d) return;
  const calendar = await calendarFor(d.business.id);
  if (calendar.name === 'internal') return;
  if (event === 'cancelled') {
    if (d.booking.externalEventId) await calendar.deleteEvent(d.booking.externalEventId);
    return;
  }
  const id = await calendar.upsertEvent(
    {
      bookingId,
      title: `${d.service}: ${d.booking.customerName} (with ${d.staff})`,
      description: `Booked via MissedCall AI. Customer phone: ${d.phone}${d.booking.notes ? `\nNotes: ${d.booking.notes}` : ''}`,
      start: d.booking.startsAt,
      end: d.booking.endsAt,
      timezone: d.business.timezone,
    },
    d.booking.externalEventId,
  );
  if (id && id !== d.booking.externalEventId)
    await db().update(bookings).set({ externalEventId: id }).where(eq(bookings.id, bookingId));
}

export async function notifyHandoff(conversationId: string, reason: string) {
  const [row] = await db()
    .select({
      businessId: conversations.businessId,
      businessName: businesses.name,
      phone: customers.phone,
      name: customers.name,
    })
    .from(conversations)
    .innerJoin(businesses, eq(businesses.id, conversations.businessId))
    .innerJoin(customers, eq(customers.id, conversations.customerId))
    .where(eq(conversations.id, conversationId));
  if (!row) return;
  const to = await ownerEmail(row.businessId);
  if (!to) return;
  const who = row.name ?? maskPhone(row.phone);
  await email().send({
    to,
    subject: `${who} needs a person`,
    html: layout(
      'A conversation needs you',
      `${p(`${who} is waiting for a reply from ${row.businessName}.`)}${p(`Reason: ${reason}`)}${button(`${config().APP_URL}/conversations/${conversationId}`, 'Open conversation')}`,
    ),
    text: `${who} is waiting for a reply. Reason: ${reason}\n${config().APP_URL}/conversations/${conversationId}`,
    tag: 'handoff',
  });
}
