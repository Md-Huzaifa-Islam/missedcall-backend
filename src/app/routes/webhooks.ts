import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { businesses, messages } from '../../db/schema.js';
import { logger } from '../../lib/logger.js';
import { normalizePhone } from '../../lib/phone.js';
import { handleInboundSms, handleMissedCall } from '../../server/conversations.js';
import { telephony } from '../../server/providers/telephony.js';
import { HttpError } from '../http.js';

const twiml = (c: Context, body = '') =>
  c.body(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, 200, {
    'content-type': 'text/xml',
  });
const xmlEscape = (s: string) => s.replace(/[<>&'"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * Reads the form body and checks X-Twilio-Signature against the public URL Twilio called
 * (PUBLIC_API_URL + path + query), so a request can't be forged or replayed to another route.
 */
async function verifiedParams(c: Context): Promise<Record<string, string>> {
  const form = await c.req.parseBody();
  const params = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, String(v)]));
  const url = `${config().PUBLIC_API_URL}${c.req.path}${new URL(c.req.url).search}`;
  if (
    !telephony().validateWebhook({ url, params, signature: c.req.header('x-twilio-signature') })
  ) {
    logger.warn({ path: c.req.path }, 'rejected webhook with an invalid Twilio signature');
    throw new HttpError(403, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  }
  return params;
}

const phone = (v: string | undefined) => (v ? (normalizePhone(v) ?? v) : '');

export const webhookRoutes = new Hono()
  /**
   * Voice URL of the Twilio number. With a forwarding number, ring it for 20 s and let the
   * Dial action report the outcome; without one, every call is a missed call.
   */
  .post('/twilio/voice', async (c) => {
    const p = await verifiedParams(c);
    const [business] = await db()
      .select()
      .from(businesses)
      .where(eq(businesses.phoneNumber, phone(p.To)));
    if (business?.forwardToNumber) {
      return twiml(
        c,
        `<Dial timeout="20" action="${xmlEscape(`${config().PUBLIC_API_URL}/api/webhooks/twilio/voice-status`)}">${xmlEscape(business.forwardToNumber)}</Dial>`,
      );
    }
    await handleMissedCall({
      businessNumber: phone(p.To),
      callerNumber: phone(p.From),
      callSid: p.CallSid ?? '',
      status: 'no-answer',
    });
    const name = business?.name ? xmlEscape(business.name) : 'us';
    return twiml(c, `<Say>Thanks for calling ${name}. We'll text you right away.</Say><Hangup/>`);
  })
  /** Dial action / status callback: no-answer, busy, failed (and canceled) mean a missed call. */
  .post('/twilio/voice-status', async (c) => {
    const p = await verifiedParams(c);
    const status = p.DialCallStatus ?? p.CallStatus ?? '';
    const result = await handleMissedCall({
      businessNumber: phone(p.To),
      callerNumber: phone(p.From),
      callSid: p.CallSid ?? '',
      status,
    });
    logger.info({ kind: result.kind, status }, 'voice status');
    return twiml(c);
  })
  /** Inbound SMS. Replies are sent asynchronously through the REST API, so TwiML stays empty. */
  .post('/twilio/sms', async (c) => {
    const p = await verifiedParams(c);
    await handleInboundSms({
      to: phone(p.To),
      from: phone(p.From),
      body: p.Body ?? '',
      sid: p.MessageSid ?? p.SmsSid ?? '',
    });
    return twiml(c);
  })
  /** Delivery receipts for outbound SMS. */
  .post('/twilio/message-status', async (c) => {
    const p = await verifiedParams(c);
    if (p.MessageSid && p.MessageStatus) {
      await db()
        .update(messages)
        .set({ deliveryStatus: p.MessageStatus })
        .where(eq(messages.providerSid, p.MessageSid));
    }
    return c.body(null, 204);
  });
