import { eq } from 'drizzle-orm';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { calendarConnections } from '../../db/schema.js';
import { decrypt, encrypt } from '../../lib/crypto.js';

export interface CalendarEvent {
  bookingId: string;
  title: string;
  description: string;
  start: Date;
  end: Date;
  timezone: string;
}

/**
 * Bookings always live in Postgres (the source of truth, guarded by the exclusion
 * constraint). A calendar provider adds outside busy time and mirrors bookings out.
 */
export interface CalendarProvider {
  readonly name: 'internal' | 'google';
  /** Busy ranges from outside MissedCall AI, applied to every staff member of the business. */
  externalBusy(from: Date, to: Date): Promise<{ start: Date; end: Date }[]>;
  /** Creates or updates the mirrored event; returns its external id. */
  upsertEvent(event: CalendarEvent, externalEventId: string | null): Promise<string | null>;
  deleteEvent(externalEventId: string): Promise<void>;
}

export class InternalCalendarProvider implements CalendarProvider {
  readonly name = 'internal' as const;
  async externalBusy() {
    return [];
  }
  async upsertEvent() {
    return null;
  }
  async deleteEvent() {}
}

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
];

export const googleRedirectUri = () =>
  `${config().PUBLIC_API_URL}/api/integrations/google/callback`;

export function googleAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: config().GOOGLE_CLIENT_ID ?? '',
    redirect_uri: googleRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  id_token?: string;
  error?: string;
}

async function tokenRequest(
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenResponse> {
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config().GOOGLE_CLIENT_ID ?? '',
      client_secret: config().GOOGLE_CLIENT_SECRET ?? '',
      ...params,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as TokenResponse;
  if (!res.ok || !json.access_token)
    throw new Error(`Google token request failed: ${json.error ?? res.status}`);
  return json;
}

/** OAuth callback: exchanges the code and stores encrypted tokens for the business. */
export async function connectGoogle(
  businessId: string,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const t = await tokenRequest(
    { code, grant_type: 'authorization_code', redirect_uri: googleRedirectUri() },
    fetchImpl,
  );
  let accountEmail: string | null = null;
  if (t.id_token) {
    const payload = JSON.parse(
      Buffer.from(t.id_token.split('.')[1] ?? '', 'base64url').toString(),
    ) as { email?: string };
    accountEmail = payload.email ?? null;
  }
  const values = {
    businessId,
    provider: 'google',
    accountEmail,
    accessTokenEnc: encrypt(t.access_token),
    refreshTokenEnc: t.refresh_token ? encrypt(t.refresh_token) : null,
    expiresAt: new Date(Date.now() + t.expires_in * 1000),
  };
  await db()
    .insert(calendarConnections)
    .values(values)
    .onConflictDoUpdate({ target: calendarConnections.businessId, set: values });
}

export class GoogleCalendarProvider implements CalendarProvider {
  readonly name = 'google' as const;

  constructor(
    private readonly businessId: string,
    private readonly calendarId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async accessToken(): Promise<string> {
    const [conn] = await db()
      .select()
      .from(calendarConnections)
      .where(eq(calendarConnections.businessId, this.businessId));
    if (!conn) throw new Error('Google Calendar is not connected');
    if (conn.expiresAt.getTime() - Date.now() > 60_000) return decrypt(conn.accessTokenEnc);
    if (!conn.refreshTokenEnc)
      throw new Error('Google token expired and no refresh token is stored');
    const t = await tokenRequest(
      { grant_type: 'refresh_token', refresh_token: decrypt(conn.refreshTokenEnc) },
      this.fetchImpl,
    );
    await db()
      .update(calendarConnections)
      .set({
        accessTokenEnc: encrypt(t.access_token),
        expiresAt: new Date(Date.now() + t.expires_in * 1000),
      })
      .where(eq(calendarConnections.businessId, this.businessId));
    return t.access_token;
  }

  private async api(path: string, init: { method: string; body?: unknown }) {
    const res = await this.fetchImpl(`https://www.googleapis.com/calendar/v3${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${await this.accessToken()}`,
        'content-type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 204 || (init.method === 'DELETE' && res.status === 410)) return {};
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`Google Calendar ${init.method} ${path} failed (${res.status})`);
    return json;
  }

  async externalBusy(from: Date, to: Date) {
    const json = (await this.api('/freeBusy', {
      method: 'POST',
      body: {
        timeMin: from.toISOString(),
        timeMax: to.toISOString(),
        items: [{ id: this.calendarId }],
      },
    })) as { calendars?: Record<string, { busy?: { start: string; end: string }[] }> };
    return (json.calendars?.[this.calendarId]?.busy ?? []).map((b) => ({
      start: new Date(b.start),
      end: new Date(b.end),
    }));
  }

  async upsertEvent(event: CalendarEvent, externalEventId: string | null) {
    const body = {
      summary: event.title,
      description: event.description,
      start: { dateTime: event.start.toISOString(), timeZone: event.timezone },
      end: { dateTime: event.end.toISOString(), timeZone: event.timezone },
      // Transparent: our own events never show up in freeBusy, so they can't block other
      // staff members; Postgres already knows about them.
      transparency: 'transparent',
      extendedProperties: { private: { missedcallBookingId: event.bookingId } },
    };
    const cal = encodeURIComponent(this.calendarId);
    const json = externalEventId
      ? await this.api(`/calendars/${cal}/events/${encodeURIComponent(externalEventId)}`, {
          method: 'PATCH',
          body,
        })
      : await this.api(`/calendars/${cal}/events`, { method: 'POST', body });
    return typeof json.id === 'string' ? json.id : externalEventId;
  }

  async deleteEvent(externalEventId: string) {
    await this.api(
      `/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(externalEventId)}`,
      { method: 'DELETE' },
    );
  }
}

/** Google when enabled and connected for this business; otherwise the internal calendar. */
export async function calendarFor(businessId: string): Promise<CalendarProvider> {
  if (config().CALENDAR_PROVIDER !== 'google') return new InternalCalendarProvider();
  const [conn] = await db()
    .select({ calendarId: calendarConnections.calendarId })
    .from(calendarConnections)
    .where(eq(calendarConnections.businessId, businessId));
  return conn
    ? new GoogleCalendarProvider(businessId, conn.calendarId)
    : new InternalCalendarProvider();
}
