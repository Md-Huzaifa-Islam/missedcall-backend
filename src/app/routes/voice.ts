import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { businesses } from '../../db/schema.js';
import { logger } from '../../lib/logger.js';
import { endVoiceCall, startVoiceCall, voiceTurn } from '../../server/voice.js';
import { businessIdOf, requireAuth, type AppEnv } from '../auth.js';
import { HttpError } from '../http.js';

/**
 * Vapi integration (spec 11-missedcall-voice). Vapi runs the phone line, speech-to-text and
 * text-to-speech, and calls us as its "custom LLM": every caller turn is answered by our own
 * agent, so voice gets the same tools and guardrails as SMS. Server events report the call end.
 */

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const bearer = (c: Context) => c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? '';

/** Custom-LLM requests: the Vapi credential sends VAPI_SECRET as a Bearer token. */
function checkBearer(c: Context) {
  const secret = config().VAPI_SECRET!;
  const given = bearer(c) || c.req.header('x-vapi-secret') || '';
  if (!given || !safeEqual(given, secret)) {
    logger.warn({ path: c.req.path }, 'rejected Vapi request with a bad token');
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Vapi credential');
  }
}

export const HMAC_WINDOW_MS = 5 * 60_000;

/** `x-signature` = hex HMAC-SHA256 of `${x-timestamp}.${raw body}`, timestamp in Unix ms. */
export function vapiSignature(secret: string, timestamp: string, rawBody: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/** Server events: HMAC signature when VAPI_HMAC_SECRET is set, otherwise the Bearer token. */
function checkEvent(c: Context, raw: string, now = Date.now()) {
  const hmac = config().VAPI_HMAC_SECRET;
  if (!hmac) return checkBearer(c);
  const ts = c.req.header('x-timestamp') ?? '';
  const sig = c.req.header('x-signature') ?? '';
  const fresh = /^\d{10,16}$/.test(ts) && Math.abs(now - Number(ts)) <= HMAC_WINDOW_MS;
  if (!fresh || !safeEqual(sig, vapiSignature(hmac, ts, raw))) {
    logger.warn({ path: c.req.path, fresh }, 'rejected Vapi event with a bad signature');
    throw new HttpError(401, 'UNAUTHORIZED', 'Invalid Vapi signature');
  }
}

const text = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((p) => (p && typeof p === 'object' && 'text' in p ? String(p.text) : ''))
      .join(' ');
  return '';
};

const completionSchema = z
  .object({
    messages: z
      .array(z.object({ role: z.string(), content: z.unknown().optional() }).passthrough())
      .default([]),
    stream: z.boolean().optional(),
    model: z.string().optional(),
    call: z
      .object({
        id: z.string().min(1),
        customer: z.object({ number: z.string().optional() }).passthrough().optional(),
        phoneNumber: z.object({ number: z.string().optional() }).passthrough().optional(),
      })
      .passthrough(),
    customer: z.object({ number: z.string().optional() }).passthrough().optional(),
    phoneNumber: z.object({ number: z.string().optional() }).passthrough().optional(),
    metadata: z.record(z.unknown()).optional(),
  })
  .passthrough();

type Completion = z.infer<typeof completionSchema>;

/** OpenAI-style chat completion, streamed (SSE) or whole, carrying the agent's spoken reply. */
function completion(c: Context, content: string, stream: boolean) {
  const id = `chatcmpl-${randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const model = 'missedcall-agent';
  if (!stream) {
    return c.json({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    });
  }
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  // One chunk per sentence lets the voice start speaking the first sentence sooner.
  const parts = content.match(/[^.!?]+[.!?]*\s*/g) ?? [content];
  const body =
    chunk({ role: 'assistant', content: '' }, null) +
    parts.map((p) => chunk({ content: p }, null)).join('') +
    chunk({}, 'stop') +
    'data: [DONE]\n\n';
  return c.body(body, 200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
}

async function answer(c: Context, input: Completion, businessId?: string) {
  const callSid = `vapi:${input.call.id}`;
  const call = await startVoiceCall({
    callSid,
    businessId: businessId ?? String(input.metadata?.businessId ?? ''),
    businessNumber: input.phoneNumber?.number ?? input.call.phoneNumber?.number,
    callerNumber: input.customer?.number ?? input.call.customer?.number,
  });
  if (!call) throw new HttpError(404, 'NOT_FOUND', 'No business matches this call');
  const userTurns = input.messages.filter((m) => m.role === 'user');
  const last = userTurns.at(-1);
  // No caller words yet: the assistant speaks first, with our greeting.
  if (!last) return completion(c, call.greeting, input.stream ?? false);
  const { reply } = await voiceTurn({
    conversationId: call.conversationId,
    callSid,
    turnKey: String(userTurns.length),
    text: text(last.content),
  });
  return completion(c, reply, input.stream ?? false);
}

const eventSchema = z.object({
  message: z
    .object({
      type: z.string(),
      call: z.object({ id: z.string() }).passthrough().optional(),
      endedReason: z.string().optional(),
      startedAt: z.string().optional(),
      endedAt: z.string().optional(),
      durationSeconds: z.number().optional(),
      recordingUrl: z.string().optional(),
      summary: z.string().optional(),
      artifact: z.object({ recordingUrl: z.string().optional() }).passthrough().optional(),
      analysis: z.object({ summary: z.string().optional() }).passthrough().optional(),
      customer: z.object({ number: z.string().optional() }).passthrough().optional(),
      phoneNumber: z.object({ number: z.string().optional() }).passthrough().optional(),
      assistant: z
        .object({ metadata: z.record(z.unknown()).optional() })
        .passthrough()
        .optional(),
    })
    .passthrough(),
});

const date = (v?: string) => {
  const d = v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
};

/** The assistant to create in Vapi for a business: our endpoints, no secrets. */
export function vapiAssistant(business: { id: string; name: string }) {
  const base = `${config().PUBLIC_API_URL}/api/voice/vapi`;
  return {
    name: `${business.name} receptionist`.slice(0, 40),
    firstMessageMode: 'assistant-speaks-first-with-model-generated-message',
    model: {
      provider: 'custom-llm',
      url: `${base}/b/${business.id}`,
      model: 'missedcall-agent',
      messages: [{ role: 'system', content: `Receptionist for ${business.name}.` }],
    },
    transcriber: { provider: 'deepgram', model: 'nova-3', language: 'en' },
    voice: { provider: 'vapi', voiceId: 'Elliot' },
    server: { url: `${base}/events` },
    serverMessages: ['end-of-call-report', 'status-update'],
    endCallPhrases: ['goodbye'],
    maxDurationSeconds: 600,
    metadata: { businessId: business.id },
  };
}

export const voiceRoutes = new Hono<AppEnv>()
  .use('/vapi/*', async (c, next) => {
    if (!config().VAPI_SECRET)
      throw new HttpError(404, 'NOT_FOUND', 'The voice agent is not configured');
    await next();
  })
  .get('/vapi/assistant', requireAuth, async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const [b] = await db()
      .select({ id: businesses.id, name: businesses.name })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    if (!b) throw new HttpError(404, 'NOT_FOUND', 'Business not found');
    return c.json({ assistant: vapiAssistant(b) });
  })
  .post('/vapi/b/:businessId/chat/completions', async (c) => {
    checkBearer(c);
    const input = completionSchema.parse(await c.req.json());
    return answer(c, input, c.req.param('businessId'));
  })
  .post('/vapi/chat/completions', async (c) => {
    checkBearer(c);
    const input = completionSchema.parse(await c.req.json());
    return answer(c, input);
  })
  .post('/vapi/events', async (c) => {
    const raw = await c.req.text();
    checkEvent(c, raw);
    let parsed: z.infer<typeof eventSchema>;
    try {
      parsed = eventSchema.parse(JSON.parse(raw));
    } catch {
      throw new HttpError(400, 'BAD_REQUEST', 'Not a Vapi server message');
    }
    const m = parsed.message;
    if (m.type !== 'end-of-call-report' || !m.call?.id) return c.json({ ok: true });
    const callSid = `vapi:${m.call.id}`;
    // A caller who hung up during the greeting never reached our LLM endpoint: open the call now
    // so the hang-up is recorded (and the caller texted back).
    await startVoiceCall({
      callSid,
      businessId: String(m.assistant?.metadata?.businessId ?? ''),
      businessNumber: m.phoneNumber?.number,
      callerNumber: m.customer?.number,
      now: date(m.startedAt),
    });
    const result = await endVoiceCall({
      callSid,
      endedReason: m.endedReason,
      startedAt: date(m.startedAt),
      endedAt: date(m.endedAt),
      durationSec: m.durationSeconds,
      recordingUrl: m.artifact?.recordingUrl ?? m.recordingUrl,
      summary: m.analysis?.summary ?? m.summary,
    });
    return c.json({ ok: true, result });
  });
