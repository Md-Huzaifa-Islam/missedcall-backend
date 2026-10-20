import { sql } from 'drizzle-orm';

import { createApp } from '../src/app/app.js';
import { db } from '../src/db/client.js';

export const app = () => createApp();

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

export async function resetDb(): Promise<void> {
  await db().execute(sql.raw(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} CASCADE`));
}

export interface JsonResponse<T = any> {
  status: number;
  body: T;
}

export async function call<T = any>(
  method: string,
  path: string,
  opts: {
    token?: string;
    json?: unknown;
    form?: Record<string, string>;
    headers?: Record<string, string>;
  } = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  let reqBody: string | undefined;
  if (opts.json !== undefined) {
    headers['content-type'] = 'application/json';
    reqBody = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    reqBody = new URLSearchParams(opts.form).toString();
  }
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await app().request(path, { method, headers, body: reqBody });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-JSON (TwiML)
  }
  return { status: res.status, body: parsed as T };
}
