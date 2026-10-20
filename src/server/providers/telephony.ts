import { createHmac, timingSafeEqual } from 'node:crypto';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { devMessages } from '../../db/schema.js';
import { mockSid } from '../../lib/ids.js';
import { now } from '../../lib/clock.js';

export interface SendSmsInput {
  from: string;
  to: string;
  body: string;
}

export interface TelephonyProvider {
  readonly name: 'mock' | 'twilio';
  sendSms(input: SendSmsInput): Promise<{ sid: string }>;
  /** Validates an inbound webhook (X-Twilio-Signature for Twilio). */
  validateWebhook(input: {
    url: string;
    params: Record<string, string>;
    signature: string | undefined;
  }): boolean;
}

/** Writes outbound SMS to `dev_messages`; the simulator renders them as a phone thread. */
export class MockTelephonyProvider implements TelephonyProvider {
  readonly name = 'mock' as const;

  async sendSms(input: SendSmsInput) {
    const sid = mockSid('SM');
    await db().insert(devMessages).values({
      fromNumber: input.from,
      toNumber: input.to,
      body: input.body,
      direction: 'OUT',
      providerSid: sid,
      createdAt: now(),
    });
    return { sid };
  }

  validateWebhook() {
    return true;
  }
}

/**
 * Twilio's request signature: base64(HMAC-SHA1(authToken, url + concat(sorted key + value))).
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
export function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}

export function validateTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  signature: string | undefined,
): boolean {
  if (!signature) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export class TwilioProvider implements TelephonyProvider {
  readonly name = 'twilio' as const;

  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendSms(input: SendSmsInput) {
    const res = await this.fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${this.accountSid}/Messages.json`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ From: input.from, To: input.to, Body: input.body }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const json = (await res.json().catch(() => ({}))) as {
      sid?: string;
      message?: string;
      code?: number;
    };
    if (!res.ok || !json.sid) {
      throw new Error(
        `Twilio send failed (${res.status}${json.code ? `, code ${json.code}` : ''}): ${json.message ?? ''}`,
      );
    }
    return { sid: json.sid };
  }

  validateWebhook(input: {
    url: string;
    params: Record<string, string>;
    signature: string | undefined;
  }) {
    return validateTwilioSignature(this.authToken, input.url, input.params, input.signature);
  }
}

let instance: TelephonyProvider | undefined;

export function telephony(): TelephonyProvider {
  if (!instance) {
    const c = config();
    instance =
      c.TELEPHONY_PROVIDER === 'twilio'
        ? new TwilioProvider(c.TWILIO_ACCOUNT_SID!, c.TWILIO_AUTH_TOKEN!)
        : new MockTelephonyProvider();
  }
  return instance;
}

/** Tests swap providers. */
export function setTelephony(p: TelephonyProvider | undefined): void {
  instance = p;
}
