import { eq } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, db } from '../src/db/client.js';
import { devEmails, devMessages } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import { twilioSignature } from '../src/server/providers/telephony.js';
import { captureJobs, createSalon, TZ, type Fixture } from './fixtures.js';
import { call, resetDb } from './helpers.js';

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
let token: string;

beforeEach(async () => {
  await resetDb();
  fx = await createSalon();
  jobs = captureJobs();
  token = (
    await call('POST', '/api/auth/login', {
      json: { email: fx.ownerEmail, password: 'Secret123!' },
    })
  ).body.token;
});
afterEach(() => jobs.stop());
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

const onboardingBody = {
  business: {
    name: 'Bright Plumbing',
    type: 'PLUMBER',
    timezone: 'America/Chicago',
    address: '9 Pipe Rd',
    tone: 'PROFESSIONAL',
    about: 'Licensed plumbers.',
  },
  hours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, open: '08:00', close: '18:00' })),
  staff: [
    {
      name: 'Ray',
      hours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: '08:00', end: '18:00' })),
    },
  ],
  services: [
    { name: 'Leak repair', durationMin: 60, priceCents: 12000, bufferMin: 30, staffNames: ['Ray'] },
  ],
  faqs: [{ question: 'Do you do emergencies?', answer: 'Yes, weekdays until 6 PM.' }],
};

describe('onboarding', () => {
  it('a new owner signs up, onboards and gets a mock +1555 number', async () => {
    const reg = await call('POST', '/api/auth/register', {
      json: { email: 'new@plumb.dev', password: 'Secret123!', name: 'Ray' },
    });
    const t = reg.body.token;
    expect((await call('GET', '/api/services', { token: t })).body.error.code).toBe(
      'ONBOARDING_REQUIRED',
    );
    const res = await call('POST', '/api/onboarding', { token: t, json: onboardingBody });
    expect(res.status).toBe(201);
    expect(res.body.business.phoneNumber).toMatch(/^\+1555\d{7}$/);
    expect(res.body.business.greetingTemplate).toContain('{business}');
    const services = (await call('GET', '/api/services', { token: t })).body.services;
    expect(services).toEqual([
      expect.objectContaining({
        name: 'Leak repair',
        priceCents: 12000,
        staffIds: [expect.any(String)],
      }),
    ]);
    expect((await call('POST', '/api/onboarding', { token: t, json: onboardingBody })).status).toBe(
      409,
    );
  });

  it('validates hours, timezone and staff references', async () => {
    const t = (
      await call('POST', '/api/auth/register', {
        json: { email: 'x@plumb.dev', password: 'Secret123!', name: 'X' },
      })
    ).body.token;
    const bad = {
      ...onboardingBody,
      business: { ...onboardingBody.business, timezone: 'Mars/Olympus' },
      hours: [{ weekday: 1, open: '18:00', close: '08:00' }],
    };
    const res = await call('POST', '/api/onboarding', { token: t, json: bad });
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(
      expect.arrayContaining(['business.timezone', 'hours.0']),
    );
    const unknownStaff = {
      ...onboardingBody,
      services: [{ ...onboardingBody.services[0], staffNames: ['Nobody'] }],
    };
    expect((await call('POST', '/api/onboarding', { token: t, json: unknownStaff })).status).toBe(
      409,
    );
  });
});

describe('settings CRUD', () => {
  it('services, staff, FAQs and hours', async () => {
    const created = await call('POST', '/api/services', {
      token,
      json: { name: 'Shave', durationMin: 20, priceCents: 1500, staffIds: [fx.staff.leo] },
    });
    expect(created.status).toBe(201);
    const id = created.body.service.id;
    const patched = await call('PATCH', `/api/services/${id}`, {
      token,
      json: { priceCents: 1800, staffIds: [fx.staff.mia, fx.staff.leo] },
    });
    expect(patched.body.service).toMatchObject({
      priceCents: 1800,
      staffIds: expect.arrayContaining([fx.staff.mia, fx.staff.leo]),
    });
    expect((await call('DELETE', `/api/services/${id}`, { token })).body).toEqual({
      deleted: true,
      deactivated: false,
    });

    const staff = await call('POST', '/api/staff', {
      token,
      json: {
        name: 'Ana',
        hours: [{ weekday: 6, start: '10:00', end: '14:00' }],
        serviceIds: [fx.services.haircut],
      },
    });
    expect(staff.body.staff).toMatchObject({
      name: 'Ana',
      hours: [{ weekday: 6, start: '10:00', end: '14:00' }],
      serviceIds: [fx.services.haircut],
    });

    const faq = await call('POST', '/api/faqs', {
      token,
      json: { question: 'Do you take cards?', answer: 'Yes, all major cards.' },
    });
    expect(faq.status).toBe(201);
    expect((await call('GET', '/api/faqs', { token })).body.faqs).toHaveLength(3);

    const hours = await call('PUT', '/api/hours', {
      token,
      json: { hours: [{ weekday: 1, open: '10:00', close: '16:00' }] },
    });
    expect(hours.status).toBe(200);
    expect((await call('GET', '/api/hours', { token })).body.hours).toEqual([
      { weekday: 1, open: '10:00', close: '16:00' },
    ]);

    const biz = await call('PATCH', '/api/business', {
      token,
      json: { tone: 'PROFESSIONAL', greetingTemplate: 'Hello from {business}!' },
    });
    expect(biz.body.business).toMatchObject({
      tone: 'PROFESSIONAL',
      greetingTemplate: 'Hello from {business}!',
    });
  });

  it('data from another business is never visible or editable', async () => {
    const other = await createSalon({ number: '+15550002222', name: 'Other' });
    const otherToken = (
      await call('POST', '/api/auth/login', {
        json: { email: other.ownerEmail, password: 'Secret123!' },
      })
    ).body.token;
    expect(
      (
        await call('PATCH', `/api/services/${fx.services.haircut}`, {
          token: otherToken,
          json: { priceCents: 1 },
        })
      ).status,
    ).toBe(404);
    expect((await call('DELETE', `/api/staff/${fx.staff.mia}`, { token: otherToken })).status).toBe(
      404,
    );
    const theirs = (await call('GET', '/api/services', { token: otherToken })).body.services.map(
      (s: { id: string }) => s.id,
    );
    expect(theirs).not.toContain(fx.services.haircut);
    expect(
      (
        await call('POST', '/api/staff', {
          token: otherToken,
          json: { name: 'X', serviceIds: [fx.services.haircut] },
        })
      ).status,
    ).toBe(409);
  });
});

describe('Twilio webhooks', () => {
  const sign = (path: string, params: Record<string, string>, token = 'unused-in-mock') =>
    twilioSignature(token, `https://api.example.test${path}`, params);

  it('voice-status no-answer → missed call → greeting; SMS webhook → agent reply (TwiML responses)', async () => {
    const voice = {
      CallSid: 'CA100',
      From: '+15557770001',
      To: '+15550001111',
      DialCallStatus: 'no-answer',
    };
    const v = await call('POST', '/api/webhooks/twilio/voice-status', {
      form: voice,
      headers: { 'x-twilio-signature': sign('/api/webhooks/twilio/voice-status', voice) },
    });
    expect(v.status).toBe(200);
    expect(v.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    await jobs.drain();
    const sms = {
      MessageSid: 'SM100',
      From: '+15557770001',
      To: '+15550001111',
      Body: 'Do you have parking?',
    };
    const s = await call('POST', '/api/webhooks/twilio/sms', { form: sms });
    expect(s.status).toBe(200);
    // Re-delivery of the same SID is ignored.
    await call('POST', '/api/webhooks/twilio/sms', { form: sms });
    expect(jobs.all.filter((j) => j.name === 'agent-reply')).toHaveLength(1);
  });

  it('voice URL without a forwarding number treats the call as missed', async () => {
    const res = await call('POST', '/api/webhooks/twilio/voice', {
      form: { CallSid: 'CA200', From: '+15557770002', To: '+15550001111' },
    });
    expect(res.body).toContain('<Say>Thanks for calling Test Salon');
    expect(jobs.all.map((j) => j.name)).toContain('greeting');
  });
});

describe('simulator API', () => {
  it('call & miss, text, and read the thread with agent internals', async () => {
    const phone = '+1 (555) 888-0001';
    const list = await call('GET', '/api/simulator/businesses');
    expect(list.body.businesses.map((b: { id: string }) => b.id)).toContain(fx.businessId);
    expect(
      (await call('POST', '/api/simulator/call', { json: { businessId: fx.businessId, phone } }))
        .status,
    ).toBe(202);
    await jobs.drain();
    await call('POST', '/api/simulator/sms', {
      json: { businessId: fx.businessId, phone, body: 'How much is a haircut?' },
    });
    await jobs.drain();
    const thread = await call(
      'GET',
      `/api/simulator/thread?businessId=${fx.businessId}&phone=${encodeURIComponent(phone)}`,
    );
    expect(thread.body.phone).toBe('+15558880001');
    expect(
      thread.body.messages.map((m: { direction: string; body: string }) => [m.direction, m.body]),
    ).toEqual([
      ['OUT', expect.stringContaining('Sorry we missed your call')],
      ['IN', 'How much is a haircut?'],
      ['OUT', 'A Haircut is $45 and takes about 45 minutes. Would you like to book one?'],
    ]);
    expect(thread.body.internals.conversation).toMatchObject({
      intent: 'FAQ',
      status: 'ACTIVE',
      mode: 'AI',
    });
    expect(thread.body.internals.steps.map((s: { toolName: string | null }) => s.toolName)).toEqual(
      ['update_state', 'get_services', null],
    );
  });

  it('rejects bad phone numbers', async () => {
    const res = await call('POST', '/api/simulator/call', {
      json: { businessId: fx.businessId, phone: '123' },
    });
    expect(res.status).toBe(422);
  });
});

describe('dashboard APIs', () => {
  async function bookedConversation() {
    const phone = '+15558880002';
    await call('POST', '/api/simulator/call', { json: { businessId: fx.businessId, phone } });
    await jobs.drain();
    for (const text of ['Can I book a beard trim tomorrow after 1?', '1', 'Jo Park', 'yes']) {
      await call('POST', '/api/simulator/sms', {
        json: { businessId: fx.businessId, phone, body: text },
      });
      await jobs.drain();
    }
  }

  it('KPIs, inbox, calendar and reports reflect a simulator booking', async () => {
    await bookedConversation();
    const dash = await call('GET', '/api/dashboard?range=7', { token });
    expect(dash.body.kpis).toMatchObject({
      missedCalls: 1,
      conversationsStarted: 1,
      responseRate: 1,
      bookingsRecovered: 1,
      recoveredRevenueCents: 2000,
    });
    expect(dash.body.kpis.avgFirstResponseMs).toBeLessThan(10_000);
    expect(dash.body.series).toHaveLength(7);

    const inbox = await call('GET', '/api/conversations?status=BOOKED', { token });
    expect(inbox.body.total).toBe(1);
    expect(inbox.body.conversations[0]).toMatchObject({ customerName: 'Jo Park', intent: 'BOOK' });
    const detail = await call('GET', `/api/conversations/${inbox.body.conversations[0].id}`, {
      token,
    });
    expect(detail.body.bookings).toHaveLength(1);
    expect(
      detail.body.steps.some((s: { toolName: string }) => s.toolName === 'create_booking'),
    ).toBe(true);

    const from = DateTime.now().setZone(TZ).startOf('day').toISO();
    const to = DateTime.now().setZone(TZ).plus({ days: 7 }).toISO();
    const cal = await call(
      'GET',
      `/api/bookings?from=${encodeURIComponent(from!)}&to=${encodeURIComponent(to!)}`,
      { token },
    );
    expect(cal.body.bookings).toEqual([
      expect.objectContaining({
        serviceName: 'Beard Trim',
        staffName: 'Mia',
        customerName: 'Jo Park',
        source: 'AI',
      }),
    ]);

    const report = await call('GET', '/api/reports/summary?range=30', { token });
    expect(report.body.topServices).toEqual([{ service: 'Beard Trim', n: 1, revenueCents: 2000 }]);

    const notes = await call('GET', '/api/notifications', { token });
    expect(notes.body.notifications[0]).toMatchObject({ kind: 'booking.created' });
  });

  it('takeover, owner reply and hand-back over the API', async () => {
    const phone = '+15558880003';
    await call('POST', '/api/simulator/call', { json: { businessId: fx.businessId, phone } });
    await jobs.drain();
    const id = (await call('GET', '/api/conversations', { token })).body.conversations[0].id;
    expect(
      (await call('POST', `/api/conversations/${id}/takeover`, { token })).body.conversation.mode,
    ).toBe('HUMAN');
    await call('POST', '/api/simulator/sms', {
      json: { businessId: fx.businessId, phone, body: 'Do you have parking?' },
    });
    await jobs.drain();
    expect(
      (
        await call('POST', `/api/conversations/${id}/reply`, {
          token,
          json: { body: 'Hi! Yes, out back.' },
        })
      ).status,
    ).toBe(201);
    let thread = (await call('GET', `/api/conversations/${id}`, { token })).body.messages.map(
      (m: { sender: string }) => m.sender,
    );
    expect(thread).toEqual(['AI', 'CUSTOMER', 'HUMAN']);
    await call('POST', `/api/conversations/${id}/handback`, { token });
    await call('POST', '/api/simulator/sms', {
      json: { businessId: fx.businessId, phone, body: 'Do you have parking?' },
    });
    await jobs.drain();
    thread = (await call('GET', `/api/conversations/${id}`, { token })).body.messages.map(
      (m: { sender: string }) => m.sender,
    );
    expect(thread).toEqual(['AI', 'CUSTOMER', 'HUMAN', 'CUSTOMER', 'AI']);
  });

  it('manual booking, double-book attempt (409), reschedule and cancel', async () => {
    const start = DateTime.now()
      .setZone(TZ)
      .plus({ days: 3 })
      .set({ hour: 10, minute: 0, second: 0, millisecond: 0 });
    const json = {
      serviceId: fx.services.haircut,
      staffId: fx.staff.mia,
      startsAt: start.toISO(),
      customerPhone: '+15558880004',
      customerName: 'Walk In',
    };
    const made = await call('POST', '/api/bookings', { token, json });
    expect(made.status).toBe(201);
    const dup = await call('POST', '/api/bookings', {
      token,
      json: { ...json, customerPhone: '+15558880005' },
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('SLOT_TAKEN');
    const moved = await call('PATCH', `/api/bookings/${made.body.booking.id}`, {
      token,
      json: { startsAt: start.plus({ hours: 2 }).toISO() },
    });
    expect(moved.status).toBe(200);
    expect(
      (await call('POST', `/api/bookings/${made.body.booking.id}/cancel`, { token })).body.booking
        .id,
    ).toBe(made.body.booking.id);
    await jobs.drain();
    // Staff changes are texted to the customer.
    const texts = await db()
      .select()
      .from(devMessages)
      .where(eq(devMessages.toNumber, '+15558880004'));
    expect(texts.map((t) => t.body)).toEqual([
      expect.stringContaining("you're booked for Haircut with Mia"),
      expect.stringContaining("you're booked for Haircut with Mia"),
      expect.stringContaining('has been cancelled'),
    ]);
    const avail = await call(
      'GET',
      `/api/availability?serviceId=${fx.services.haircut}&from=${encodeURIComponent(start.startOf('day').toISO()!)}&to=${encodeURIComponent(start.plus({ days: 1 }).startOf('day').toISO()!)}`,
      { token },
    );
    expect(avail.body.slots.length).toBeGreaterThan(20);
  });

  it('callbacks list and done toggle', async () => {
    const phone = '+15558880006';
    await call('POST', '/api/simulator/call', { json: { businessId: fx.businessId, phone } });
    await jobs.drain();
    await call('POST', '/api/simulator/sms', {
      json: { businessId: fx.businessId, phone, body: 'Please call me back tomorrow morning' },
    });
    await jobs.drain();
    const list = await call('GET', '/api/callbacks', { token });
    expect(list.body.callbacks).toEqual([
      expect.objectContaining({ done: false, preferredTime: expect.stringContaining('(morning)') }),
    ]);
    const done = await call('PATCH', `/api/callbacks/${list.body.callbacks[0].id}`, {
      token,
      json: { done: true },
    });
    expect(done.body.callback.done).toBe(true);
  });

  it('daily summary appears in the dev inbox and on reports', async () => {
    await bookedConversation();
    await jobs.drain();
    const sent = await call('POST', '/api/dev/daily-summary', { token });
    expect(sent.status).toBe(201);
    const inbox = await call('GET', '/api/dev/inbox', { token });
    const summary = inbox.body.emails.find((e: { tag: string }) => e.tag === 'daily-summary');
    expect(summary.subject).toMatch(
      /^Daily summary \d{4}-\d{2}-\d{2}: 1 bookings from 1 missed calls$/,
    );
    const full = await call('GET', `/api/dev/inbox/${summary.id}`, { token });
    expect(full.body.email.html).toContain('Bookings made by the assistant');
    expect(inbox.body.emails.some((e: { tag: string }) => e.tag === 'booking')).toBe(true);
    const daily = await call('GET', '/api/reports/daily', { token });
    expect(daily.body.summaries).toHaveLength(1);
    expect(daily.body.summaries[0].payload).toMatchObject({
      missedCalls: 1,
      bookingsMade: 1,
      bookedRevenueCents: 2000,
    });
    // Another business's owner can't read this inbox.
    const other = await createSalon({ number: '+15550003333' });
    const otherToken = (
      await call('POST', '/api/auth/login', {
        json: { email: other.ownerEmail, password: 'Secret123!' },
      })
    ).body.token;
    expect((await call('GET', `/api/dev/inbox/${summary.id}`, { token: otherToken })).status).toBe(
      404,
    );
    expect(await db().select().from(devEmails)).not.toHaveLength(0);
  });

  it('the calendar feed keeps completed bookings and hides cancelled ones unless asked', async () => {
    const start = DateTime.now()
      .setZone(TZ)
      .plus({ days: 2 })
      .set({ hour: 10, minute: 0, second: 0, millisecond: 0 });
    const base = {
      serviceId: fx.services.haircut,
      staffId: fx.staff.mia,
      customerName: 'Feed Test',
    };
    const a = await call('POST', '/api/bookings', {
      token,
      json: { ...base, startsAt: start.toISO(), customerPhone: '+15558880101' },
    });
    const b = await call('POST', '/api/bookings', {
      token,
      json: { ...base, startsAt: start.plus({ hours: 2 }).toISO(), customerPhone: '+15558880102' },
    });
    await call('POST', `/api/bookings/${a.body.booking.id}/complete`, { token });
    await call('POST', `/api/bookings/${b.body.booking.id}/cancel`, { token });
    const range = `from=${encodeURIComponent(start.startOf('day').toISO()!)}&to=${encodeURIComponent(start.plus({ days: 1 }).startOf('day').toISO()!)}`;
    const feed = await call('GET', `/api/bookings?${range}`, { token });
    expect(feed.body.bookings.map((x: { status: string }) => x.status)).toEqual(['COMPLETED']);
    const all = await call('GET', `/api/bookings?${range}&includeCancelled=true`, { token });
    expect(all.body.bookings.map((x: { status: string }) => x.status)).toEqual([
      'COMPLETED',
      'CANCELLED',
    ]);
  });
});
