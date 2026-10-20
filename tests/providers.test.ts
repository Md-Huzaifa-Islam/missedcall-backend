import twilio from 'twilio';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetConfig } from '../src/config.js';
import { closeDb, db } from '../src/db/client.js';
import { calendarConnections } from '../src/db/schema.js';
import { encrypt, decrypt } from '../src/lib/crypto.js';
import { maskPhone, normalizePhone } from '../src/lib/phone.js';
import { closeRedis } from '../src/lib/redis.js';
import { AnthropicProvider } from '../src/server/agent/llm/anthropic.js';
import { OpenAiProvider } from '../src/server/agent/llm/openai.js';
import type { ChatItem } from '../src/server/agent/llm/types.js';
import { TOOL_SPECS } from '../src/server/agent/tool-schemas.js';
import { GoogleCalendarProvider, googleAuthUrl } from '../src/server/providers/calendar.js';
import { ResendProvider } from '../src/server/providers/email.js';
import {
  setTelephony,
  TwilioProvider,
  twilioSignature,
  validateTwilioSignature,
} from '../src/server/providers/telephony.js';
import { createSalon } from './fixtures.js';
import { call, resetDb } from './helpers.js';

type Captured = { url: string; init: RequestInit };
function fakeFetch(responses: ((req: Captured) => Response)[]) {
  const calls: Captured[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const req = { url: String(url), init };
    calls.push(req);
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return next(req);
  }) as typeof fetch;
  return { impl, calls };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterAll(async () => {
  await closeDb();
  await closeRedis();
});

describe('phone helpers', () => {
  it('normalises to E.164 and masks for logs', () => {
    expect(normalizePhone('(555) 123-4567')).toBe('+15551234567');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('12')).toBeNull();
    expect(maskPhone('+15551234567')).toBe('+15*****4567');
  });
});

describe('Twilio', () => {
  const token = '12345abcdef';
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = {
    CallSid: 'CA1234567890ABCDE',
    Caller: '+12349013030',
    Digits: '1234',
    From: '+12349013030',
    To: '+18005551212',
  };

  it('our signature matches the official twilio library', () => {
    const ours = twilioSignature(token, url, params);
    expect(twilio.validateRequest(token, ours, url, params)).toBe(true);
    expect(validateTwilioSignature(token, url, params, ours)).toBe(true);
  });

  it('rejects tampered params, wrong URL, wrong token and missing header', () => {
    const sig = twilioSignature(token, url, params);
    expect(validateTwilioSignature(token, url, { ...params, Digits: '9999' }, sig)).toBe(false);
    expect(validateTwilioSignature(token, `${url}&x=1`, params, sig)).toBe(false);
    expect(validateTwilioSignature('other', url, params, sig)).toBe(false);
    expect(validateTwilioSignature(token, url, params, undefined)).toBe(false);
  });

  it('sends SMS through the REST API with basic auth', async () => {
    const f = fakeFetch([() => json({ sid: 'SMabc' }, 201)]);
    const p = new TwilioProvider('ACxyz', 'tok', f.impl);
    expect(await p.sendSms({ from: '+15550001111', to: '+15550002222', body: 'Hi' })).toEqual({
      sid: 'SMabc',
    });
    expect(f.calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACxyz/Messages.json');
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('ACxyz:tok').toString('base64')}`,
    );
    expect(String(f.calls[0]!.init.body)).toBe('From=%2B15550001111&To=%2B15550002222&Body=Hi');
    const failing = new TwilioProvider(
      'ACxyz',
      'tok',
      fakeFetch([() => json({ code: 21610, message: 'unsubscribed' }, 400)]).impl,
    );
    await expect(failing.sendSms({ from: 'a', to: 'b', body: 'c' })).rejects.toThrow(/code 21610/);
  });

  describe('webhooks in Twilio mode', () => {
    beforeEach(async () => {
      await resetDb();
      await createSalon();
      setTelephony(new TwilioProvider('ACxyz', 'real-token'));
    });
    afterEach(() => setTelephony(undefined));

    it('a forged webhook is refused with 403; a signed one is accepted', async () => {
      const form = { MessageSid: 'SM1', From: '+15556667777', To: '+15550001111', Body: 'hello' };
      const forged = await call('POST', '/api/webhooks/twilio/sms', {
        form,
        headers: { 'x-twilio-signature': 'bogus' },
      });
      expect(forged.status).toBe(403);
      const sig = twilioSignature(
        'real-token',
        'https://api.example.test/api/webhooks/twilio/sms',
        form,
      );
      const ok = await call('POST', '/api/webhooks/twilio/sms', {
        form,
        headers: { 'x-twilio-signature': sig },
      });
      expect(ok.status).toBe(200);
    });
  });
});

describe('Resend', () => {
  it('posts the email with a bearer key', async () => {
    const f = fakeFetch([() => json({ id: 'em_1' })]);
    const r = new ResendProvider('re_key', 'MissedCall <n@x.dev>', f.impl);
    expect(
      await r.send({ to: 'o@x.dev', subject: 'S', html: '<p>h</p>', text: 't', tag: 'booking' }),
    ).toEqual({ id: 'em_1' });
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body).toMatchObject({
      from: 'MissedCall <n@x.dev>',
      to: ['o@x.dev'],
      subject: 'S',
      tags: [{ name: 'category', value: 'booking' }],
    });
  });
});

describe('Google Calendar', () => {
  beforeEach(resetDb);

  it('auth URL asks for offline access with calendar scopes and the signed state', () => {
    const u = new URL(googleAuthUrl('STATE'));
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('scope')).toContain(
      'https://www.googleapis.com/auth/calendar.events',
    );
    expect(u.searchParams.get('redirect_uri')).toBe(
      'https://api.example.test/api/integrations/google/callback',
    );
    expect(u.searchParams.get('state')).toBe('STATE');
  });

  it('refreshes an expired token, reads freeBusy and inserts transparent events', async () => {
    const fx = await createSalon();
    await db()
      .insert(calendarConnections)
      .values({
        businessId: fx.businessId,
        accessTokenEnc: encrypt('old'),
        refreshTokenEnc: encrypt('refresh-1'),
        expiresAt: new Date(Date.now() - 1000),
      });
    const f = fakeFetch([
      () => json({ access_token: 'new-token', expires_in: 3600 }),
      () =>
        json({
          calendars: {
            primary: { busy: [{ start: '2026-11-10T15:00:00Z', end: '2026-11-10T16:00:00Z' }] },
          },
        }),
      () => json({ id: 'evt_1' }),
      () => json({ id: 'evt_1' }),
      () => new Response(null, { status: 204 }),
    ]);
    const g = new GoogleCalendarProvider(fx.businessId, 'primary', f.impl);
    const busy = await g.externalBusy(
      new Date('2026-11-10T00:00:00Z'),
      new Date('2026-11-11T00:00:00Z'),
    );
    expect(busy).toEqual([
      { start: new Date('2026-11-10T15:00:00Z'), end: new Date('2026-11-10T16:00:00Z') },
    ]);
    expect(String(f.calls[0]!.init.body)).toContain(
      'grant_type=refresh_token&refresh_token=refresh-1',
    );
    expect((f.calls[1]!.init.headers as Record<string, string>).authorization).toBe(
      'Bearer new-token',
    );
    const [conn] = await db().select().from(calendarConnections);
    expect(decrypt(conn!.accessTokenEnc)).toBe('new-token');

    const event = {
      bookingId: 'b1',
      title: 'Haircut',
      description: 'd',
      start: new Date('2026-11-10T15:00:00Z'),
      end: new Date('2026-11-10T15:45:00Z'),
      timezone: 'America/New_York',
    };
    expect(await g.upsertEvent(event, null)).toBe('evt_1');
    const inserted = JSON.parse(String(f.calls[2]!.init.body));
    expect(inserted).toMatchObject({
      transparency: 'transparent',
      extendedProperties: { private: { missedcallBookingId: 'b1' } },
    });
    await g.upsertEvent(event, 'evt_1');
    expect(f.calls[3]!.init.method).toBe('PATCH');
    expect(f.calls[3]!.url).toContain('/calendars/primary/events/evt_1');
    await g.deleteEvent('evt_1');
    expect(f.calls[4]!.init.method).toBe('DELETE');
  });

  it('the integrations endpoint refuses to start OAuth when Google is not configured', async () => {
    const fx = await createSalon();
    const token = (
      await call('POST', '/api/auth/login', {
        json: { email: fx.ownerEmail, password: 'Secret123!' },
      })
    ).body.token;
    const res = await call('GET', '/api/integrations/google/connect', { token });
    expect(res.status).toBe(409);
    const info = await call('GET', '/api/integrations', { token });
    expect(info.body).toMatchObject({
      telephony: { provider: 'mock' },
      calendar: { provider: 'internal', connected: false },
    });
    resetConfig();
  });
});

describe('LLM adapters', () => {
  const transcript: ChatItem[] = [
    { role: 'user', content: 'book a haircut' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 't1', name: 'get_services', args: {} },
        { id: 't2', name: 'update_state', args: { intent: 'BOOK' } },
      ],
      raw: [
        { type: 'tool_use', id: 't1', name: 'get_services', input: {} },
        { type: 'tool_use', id: 't2', name: 'update_state', input: { intent: 'BOOK' } },
      ],
    },
    { role: 'tool', toolCallId: 't1', name: 'get_services', content: '{"services":[]}' },
    { role: 'tool', toolCallId: 't2', name: 'update_state', content: '{"status":"OK"}' },
  ];

  it('Anthropic: replays assistant blocks unchanged and merges tool results into one user turn', () => {
    const msgs = AnthropicProvider.toMessages(transcript);
    expect(msgs).toHaveLength(3);
    expect(msgs[1]).toEqual({
      role: 'assistant',
      content: transcript[1]!.role === 'assistant' ? transcript[1]!.raw : null,
    });
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: '{"services":[]}' },
        { type: 'tool_result', tool_use_id: 't2', content: '{"status":"OK"}' },
      ],
    });
  });

  it('OpenAI: function-calling message shapes and tool call parsing', async () => {
    const msgs = OpenAiProvider.toMessages('sys', transcript);
    expect(msgs[2]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        { id: 't1', type: 'function', function: { name: 'get_services', arguments: '{}' } },
        expect.anything(),
      ],
    });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: '{"services":[]}' });
    const f = fakeFetch([
      () =>
        json({
          model: 'gpt-x',
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  { id: 'c1', function: { name: 'get_services', arguments: '{}' } },
                  { id: 'c2', function: { name: 'x', arguments: '{bad' } },
                ],
              },
            },
          ],
        }),
    ]);
    const p = new OpenAiProvider('k', 'gpt-x', f.impl);
    const res = await p.next({
      system: 's',
      messages: transcript,
      tools: TOOL_SPECS,
      context: null as never,
    });
    expect(res.toolCalls).toEqual([
      { id: 'c1', name: 'get_services', args: {} },
      { id: 'c2', name: 'x', args: { __invalidJson: '{bad' } },
    ]);
    const sent = JSON.parse(String(f.calls[0]!.init.body));
    expect(sent.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(
      TOOL_SPECS.map((t) => t.name),
    );
  });

  it('tool JSON schemas are strict objects', () => {
    const booking = TOOL_SPECS.find((t) => t.name === 'create_booking')!;
    expect(booking.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['serviceId', 'slotStart', 'staffId', 'customerName'],
    });
  });
});
