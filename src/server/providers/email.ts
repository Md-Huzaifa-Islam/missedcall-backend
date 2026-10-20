import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { devEmails } from '../../db/schema.js';
import { now } from '../../lib/clock.js';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** e.g. "booking", "daily-summary"; shown in the dev inbox. */
  tag?: string;
}

export interface EmailProvider {
  readonly name: 'mock' | 'resend';
  send(message: EmailMessage): Promise<{ id: string }>;
}

/** Stores emails in `dev_emails`, listed on the web app's `/dev/inbox`. */
export class MockEmailProvider implements EmailProvider {
  readonly name = 'mock' as const;

  async send(message: EmailMessage) {
    const [row] = await db()
      .insert(devEmails)
      .values({
        toAddress: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        tag: message.tag,
        createdAt: now(),
      })
      .returning({ id: devEmails.id });
    return { id: row!.id };
  }
}

export class ResendProvider implements EmailProvider {
  readonly name = 'resend' as const;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(message: EmailMessage) {
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: this.from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        tags: message.tag ? [{ name: 'category', value: message.tag }] : undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok || !json.id)
      throw new Error(`Resend send failed (${res.status}): ${json.message ?? ''}`);
    return { id: json.id };
  }
}

let instance: EmailProvider | undefined;

export function email(): EmailProvider {
  if (!instance) {
    const c = config();
    instance =
      c.EMAIL_PROVIDER === 'resend'
        ? new ResendProvider(c.RESEND_API_KEY!, c.EMAIL_FROM)
        : new MockEmailProvider();
  }
  return instance;
}

export function setEmail(p: EmailProvider | undefined): void {
  instance = p;
}
