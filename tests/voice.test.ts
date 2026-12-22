import { and, asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { vapiSignature } from '../src/app/routes/voice.js';
import { resetConfig } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import { bookings, calls, conversations, devMessages, messages } from '../src/db/schema.js';
import { closeRedis } from '../src/lib/redis.js';
import { tidySpoken } from '../src/server/agent/guardrails.js';
import { BUSINESS_NUMBER, Caller, captureJobs, createSalon, type Fixture } from './fixtures.js';
import { app, call, resetDb } from './helpers.js';

const SECRET = 'vapi-test-secret-0123456789abcdef';
const HMAC = 'vapi-hmac-secret-0123456789';
const auth = { authorization: `Bearer ${SECRET}` };

let fx: Fixture;
let jobs: ReturnType<typeof captureJobs>;
let seq = 0;

beforeEach(async () => {
  process.env.VAPI_SECRET = SECRET;
  delete process.env.VAPI_HMAC_SECRET;
  resetConfig();
  await resetDb();
  fx = await createSalon();
  jobs = captureJobs();
});
afterEach(() => {
  jobs.stop();
  delete process.env.VAPI_SECRET;
  delete process.env.VAPI_HMAC_SECRET;
  resetConfig();
});
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

/** A caller on a Vapi call: keeps the OpenAI-style history the way Vapi sends it. */
class VapiCall {
  readonly id = `call-${Date.now()}-${++seq}`;
  readonly phone = `+1555300${String(1000 + seq).slice(-4)}`;
  history: { role: string; content: string }[] = [{ role: 'system', content: 'Receptionist.' }];

  body(extra: object = {}) {
    return {
      model: 'missedcall-agent',
      messages: this.history,
      call: { id: this.id, customer: { number: this.phone } },
      phoneNumber: { number: BUSINESS_NUMBER },
      ...extra,
    };
  }

  async turn(text?: string, opts: { stream?: boolean } = {}) {
    if (text !== undefined) this.history.push({ role: 'user', content: text });
    const res = await call('POST', '/api/voice/vapi/chat/completions', {
      json: this.body({ stream: opts.stream ?? false }),
      headers: auth,
    });
    expect(res.status).toBe(200);
    const reply = opts.stream
      ? sseText(res.body as string)
      : (res.body as any).choices[0].message.content;
    this.history.push({ role: 'assistant', content: reply });
    await jobs.drain();
    return reply as string;
  }

  async conversation() {
    const [c] = await db()
      .select({ conv: conversations })
      .from(calls)
      .innerJoin(conversations, eq(conversations.id, calls.conversationId))
      .where(eq(calls.providerCallSid, `vapi:${this.id}`));
    return c!.conv;
  }

  async texts() {
    const rows = await db()
      .select({ body: devMessages.body })
      .from(devMessages)
      .where(eq(devMessages.toNumber, this.phone))
      .orderBy(asc(devMessages.createdAt));
    return rows.map((r) => r.body);
  }
}

function sseText(raw: string) {
  const lines = raw.split('\n\n').filter((l) => l.startsWith('data: '));
  expect(lines.at(-1)).toBe('data: [DONE]');
  return lines
    .slice(0, -1)
    .map((l) => JSON.parse(l.slice(6)).choices[0].delta.content ?? '')
    .join('');
}

async function endOfCall(id: string, extra: object = {}, headers: Record<string, string> = auth) {
  return call('POST', '/api/voice/vapi/events', {
    json: {
      message: {
        type: 'end-of-call-report',
        call: { id },
        endedReason: 'customer-ended-call',
        startedAt: new Date(Date.now() - 95_000).toISOString(),
        endedAt: new Date().toISOString(),
        artifact: { recordingUrl: 'https://storage.vapi.ai/rec.wav' },
        analysis: { summary: 'Caller booked a haircut.' },
        phoneNumber: { number: BUSINESS_NUMBER },
        ...extra,
      },
    },
    headers,
  });
}

describe('voice agent over Vapi (mock LLM)', () => {
  it('answers, books on the phone after the caller confirms, then texts a confirmation', async () => {
    const v = new VapiCall();
    expect(await v.turn()).toContain('Thanks for calling Test Salon');

    const offer = await v.turn('Hi, can I book a haircut tomorrow after 2?', { stream: true });
    expect(offer).toMatch(/Option 1: .+ with (Mia|Leo)/);
    expect(offer).not.toMatch(/\n/);
    expect(await v.turn('2')).toBe('Great choice! What name should I put the booking under?');
    expect(await v.turn('Sarah Lee')).toMatch(/correct\?$/);
    expect(await db().select().from(bookings)).toHaveLength(0);
    expect(await v.turn('Yes please')).toMatch(/^You're booked!/);

    const [b] = await db().select().from(bookings);
    expect(b).toMatchObject({ status: 'CONFIRMED', source: 'AI', customerName: 'Sarah Lee' });
    const conv = await v.conversation();
    expect(conv).toMatchObject({ channel: 'VOICE', status: 'BOOKED' });
    expect(await v.texts()).toEqual([]); // spoken replies are never texted

    const spoken = await db()
      .select({ direction: messages.direction, status: messages.deliveryStatus })
      .from(messages)
      .where(eq(messages.conversationId, conv.id));
    expect(spoken.filter((m) => m.direction === 'OUT').every((m) => m.status === 'spoken')).toBe(
      true,
    );

    const ended = await endOfCall(v.id);
    expect(ended.body.result).toEqual({ kind: 'ended', outcome: 'BOOKED' });
    const [row] = await db()
      .select()
      .from(calls)
      .where(eq(calls.providerCallSid, `vapi:${v.id}`));
    expect(row).toMatchObject({
      kind: 'VOICE_AGENT',
      status: 'completed',
      endedReason: 'customer-ended-call',
      recordingUrl: 'https://storage.vapi.ai/rec.wav',
      summary: 'Caller booked a haircut.',
    });
    expect(row!.durationSec).toBeGreaterThanOrEqual(94);
    const texts = await v.texts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(/^Test Salon: thanks for calling! You're booked for Haircut with/);

    // The report can arrive twice: it is handled once.
    expect((await endOfCall(v.id)).body.result).toEqual({ kind: 'duplicate' });
    expect(await v.texts()).toHaveLength(1);
  });

  it('answers a resent turn once, with the reply already given', async () => {
    const v = new VapiCall();
    await v.turn();
    const first = await v.turn('Hi, can I book a haircut tomorrow after 2?');
    v.history.pop(); // Vapi retries the same request
    const again = await call('POST', '/api/voice/vapi/chat/completions', {
      json: v.body(),
      headers: auth,
    });
    expect(again.body.choices[0].message.content).toBe(first);
    const conv = await v.conversation();
    const inbound = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conv.id), eq(messages.direction, 'IN')));
    expect(inbound).toHaveLength(1);
  });

  it('refuses requests without the Vapi credential, and is off without VAPI_SECRET', async () => {
    const v = new VapiCall();
    const none = await call('POST', '/api/voice/vapi/chat/completions', { json: v.body() });
    expect(none.status).toBe(401);
    const wrong = await call('POST', '/api/voice/vapi/chat/completions', {
      json: v.body(),
      headers: { authorization: 'Bearer nope' },
    });
    expect(wrong.status).toBe(401);
    expect(await db().select().from(calls)).toHaveLength(0);

    delete process.env.VAPI_SECRET;
    resetConfig();
    const off = await call('POST', '/api/voice/vapi/chat/completions', {
      json: v.body(),
      headers: auth,
    });
    expect(off.status).toBe(404);
  });

  it('finds the business from the assistant URL when the number is not on the request', async () => {
    const v = new VapiCall();
    const res = await call('POST', `/api/voice/vapi/b/${fx.businessId}/chat/completions`, {
      json: { messages: [], call: { id: v.id } },
      headers: auth,
    });
    expect(res.body.choices[0].message.content).toContain('Test Salon');
    const unknown = await call('POST', '/api/voice/vapi/chat/completions', {
      json: { messages: [], call: { id: 'other' }, phoneNumber: { number: '+15559999999' } },
      headers: auth,
    });
    expect(unknown.status).toBe(404);
  });

  it('verifies HMAC-signed server events and rejects bad or stale signatures', async () => {
    process.env.VAPI_HMAC_SECRET = HMAC;
    resetConfig();
    const v = new VapiCall();
    await v.turn();
    await v.turn('What time do you close on Friday?');
    const raw = JSON.stringify({
      message: {
        type: 'end-of-call-report',
        call: { id: v.id },
        endedReason: 'assistant-ended-call',
      },
    });
    const send = (ts: string, sig: string) =>
      app().request('/api/voice/vapi/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-timestamp': ts, 'x-signature': sig },
        body: raw,
      });
    const now = String(Date.now());
    expect((await send(now, 'bad')).status).toBe(401);
    const stale = String(Date.now() - 10 * 60_000);
    expect((await send(stale, vapiSignature(HMAC, stale, raw))).status).toBe(401);
    // The Bearer token alone is not enough once HMAC is on.
    expect((await endOfCall(v.id)).status).toBe(401);
    const ok = await send(now, vapiSignature(HMAC, now, raw));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ result: { kind: 'ended', outcome: 'ANSWERED' } });
    expect((await v.conversation()).status).toBe('CLOSED');
  });

  it('texts back a caller who hung up before saying anything', async () => {
    const v = new VapiCall();
    // Hung up during the greeting: the LLM endpoint was never called.
    const res = await endOfCall(v.id, { customer: { number: v.phone } });
    expect(res.body.result).toEqual({ kind: 'ended', outcome: 'TEXTED_BACK' });
    await jobs.drain();
    expect(await v.texts()).toEqual([expect.stringContaining('Sorry we missed your call')]);
    // The texting continues in its own SMS conversation, not in the call transcript.
    const caller = new Caller(v.phone, jobs);
    const conv = await caller.conversation();
    const all = await db()
      .select()
      .from(conversations)
      .where(eq(conversations.customerId, conv.customerId));
    expect(all.map((c) => c.channel).sort()).toEqual(['SMS', 'VOICE']);
    await caller.say('Hi, can I book a haircut tomorrow after 2?');
    const sms = all.find((c) => c.channel === 'SMS')!;
    const replies = await db()
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, sms.id), eq(messages.direction, 'OUT')));
    expect(replies.length).toBe(2);
  });

  it('a handoff on the phone ends politely and leaves the call for staff', async () => {
    const v = new VapiCall();
    await v.turn();
    const reply = await v.turn('Can I talk to a real person please?');
    expect(reply).not.toMatch(/text you/i);
    expect((await v.conversation()).status).toBe('NEEDS_HUMAN');
    expect(await v.turn('Hello?')).toMatch(/someone will call you back/);
    expect((await endOfCall(v.id)).body.result).toEqual({ kind: 'ended', outcome: 'NEEDS_HUMAN' });
  });
});

describe('voice simulator', () => {
  it('runs a browser call through the same voice functions', async () => {
    const phone = '+15553009999';
    const start = await call('POST', '/api/simulator/voice/start', {
      json: { businessId: fx.businessId, phone },
    });
    expect(start.status).toBe(201);
    expect(start.body.reply).toContain('Thanks for calling Test Salon');
    const id = start.body.callId as string;
    const say = await call('POST', `/api/simulator/voice/${id}/say`, {
      json: { text: 'What services do you offer?' },
    });
    expect(say.status).toBe(200);
    expect(say.body.reply.length).toBeGreaterThan(0);
    const thread = await call(
      'GET',
      `/api/simulator/thread?businessId=${fx.businessId}&phone=${encodeURIComponent(phone)}`,
    );
    expect(thread.body.internals.conversation.id).toBe(start.body.conversationId);
    const hang = await call('POST', `/api/simulator/voice/${id}/hangup`);
    expect(hang.body.result).toEqual({ kind: 'ended', outcome: 'ANSWERED' });
    const again = await call('POST', `/api/simulator/voice/${id}/say`, { json: { text: 'hi' } });
    expect(again.status).toBe(409);
    expect(
      (await call('POST', '/api/simulator/voice/not-a-call/say', { json: { text: 'x' } })).status,
    ).toBe(404);
  });

  it('owner gets a ready-to-paste Vapi assistant without secrets', async () => {
    const token = (
      await call('POST', '/api/auth/login', {
        json: { email: fx.ownerEmail, password: 'Secret123!' },
      })
    ).body.token;
    const res = await call('GET', '/api/voice/vapi/assistant', { token });
    expect(res.status).toBe(200);
    expect(res.body.assistant.model).toMatchObject({
      provider: 'custom-llm',
      url: `https://api.example.test/api/voice/vapi/b/${fx.businessId}`,
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect((await call('GET', '/api/voice/vapi/assistant')).status).toBe(401);
    const integrations = await call('GET', '/api/integrations', { token });
    expect(integrations.body.voice).toMatchObject({ provider: 'vapi', enabled: true });
    expect(integrations.body.voice.assistant.server.url).toBe(
      'https://api.example.test/api/voice/vapi/events',
    );
  });
});

describe('spoken reply tidying', () => {
  it('turns lists into speakable sentences and drops links', () => {
    expect(
      tidySpoken(
        'Openings:\n1) 2:00 PM with Mia\n2) 2:30 PM with Leo\nWhich one? https://x.test/a',
      ),
    ).toBe('Openings: Option 1: 2:00 PM with Mia. Option 2: 2:30 PM with Leo. Which one?');
  });
});

describe('voice calls in the inbox', () => {
  it('lists the call with its details, and a staff reply follows up by SMS', async () => {
    const token = (
      await call('POST', '/api/auth/login', {
        json: { email: fx.ownerEmail, password: 'Secret123!' },
      })
    ).body.token;
    const v = new VapiCall();
    await v.turn();
    await v.turn('What time do you close on Friday?');
    await endOfCall(v.id);
    const list = await call('GET', '/api/conversations', { token });
    const row = list.body.conversations.find((c: any) => c.customerPhone === v.phone);
    expect(row.channel).toBe('VOICE');
    const detail = await call('GET', `/api/conversations/${row.id}`, { token });
    expect(detail.body.calls[0]).toMatchObject({
      kind: 'VOICE_AGENT',
      summary: 'Caller booked a haircut.',
      recordingUrl: 'https://storage.vapi.ai/rec.wav',
    });
    const reply = await call('POST', `/api/conversations/${row.id}/reply`, {
      token,
      json: { body: 'Thanks for calling! Anything else?' },
    });
    expect(reply.status).toBe(201);
    expect(reply.body.conversationId).not.toBe(row.id);
    expect(await v.texts()).toEqual(['Thanks for calling! Anything else?']);
  });
});
