import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { jwtVerify, SignJWT } from 'jose';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { businesses, calendarConnections } from '../../db/schema.js';
import { logger } from '../../lib/logger.js';
import {
  connectGoogle,
  googleAuthUrl,
  googleRedirectUri,
} from '../../server/providers/calendar.js';
import { businessIdOf, requireAuth, requireOwner, type AppEnv } from '../auth.js';
import { HttpError } from '../http.js';
import { vapiAssistant } from './voice.js';

const secret = () => new TextEncoder().encode(config().JWT_SECRET);

/** OAuth `state`: a 10-minute signed token naming the business, so the callback can't be forged. */
const signState = (businessId: string) =>
  new SignJWT({ businessId })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('google-oauth')
    .setExpirationTime('10m')
    .sign(secret());

export const integrationRoutes = new Hono<AppEnv>()
  .get('/google/callback', async (c) => {
    const back = (status: string) =>
      c.redirect(`${config().APP_URL}/settings/integrations?google=${status}`);
    const code = c.req.query('code');
    const state = c.req.query('state');
    if (!code || !state) return back('cancelled');
    try {
      const { payload } = await jwtVerify(state, secret(), {
        audience: 'google-oauth',
        algorithms: ['HS256'],
      });
      await connectGoogle(String(payload.businessId), code);
      return back('connected');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'google oauth callback failed');
      return back('error');
    }
  })
  .use('*', requireAuth)
  .get('/', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const cfg = config();
    const [conn] = await db()
      .select()
      .from(calendarConnections)
      .where(eq(calendarConnections.businessId, businessId));
    const [b] = await db()
      .select({
        name: businesses.name,
        phoneNumber: businesses.phoneNumber,
        forwardToNumber: businesses.forwardToNumber,
      })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    return c.json({
      telephony: {
        provider: cfg.TELEPHONY_PROVIDER,
        phoneNumber: b?.phoneNumber,
        forwardToNumber: b?.forwardToNumber ?? null,
        webhooks: {
          voice: `${cfg.PUBLIC_API_URL}/api/webhooks/twilio/voice`,
          voiceStatus: `${cfg.PUBLIC_API_URL}/api/webhooks/twilio/voice-status`,
          sms: `${cfg.PUBLIC_API_URL}/api/webhooks/twilio/sms`,
          messageStatus: `${cfg.PUBLIC_API_URL}/api/webhooks/twilio/message-status`,
        },
      },
      llm: {
        provider: cfg.LLM_PROVIDER,
        model:
          cfg.LLM_PROVIDER === 'openai'
            ? cfg.OPENAI_MODEL
            : cfg.LLM_PROVIDER === 'anthropic'
              ? cfg.ANTHROPIC_MODEL
              : 'mock-agent-v1',
      },
      email: { provider: cfg.EMAIL_PROVIDER },
      // Vapi assistant to paste (URLs and business id only; the secret stays in Vapi's credential).
      voice: {
        provider: 'vapi',
        enabled: Boolean(cfg.VAPI_SECRET),
        signedEvents: Boolean(cfg.VAPI_HMAC_SECRET),
        assistant: vapiAssistant({ id: businessId, name: b?.name ?? 'Business' }),
      },
      calendar: {
        provider: cfg.CALENDAR_PROVIDER,
        googleAvailable: cfg.CALENDAR_PROVIDER === 'google',
        redirectUri: googleRedirectUri(),
        connected: Boolean(conn),
        accountEmail: conn?.accountEmail ?? null,
      },
    });
  })
  .get('/google/connect', requireOwner, async (c) => {
    if (config().CALENDAR_PROVIDER !== 'google') {
      throw new HttpError(
        409,
        'GOOGLE_DISABLED',
        'Set CALENDAR_PROVIDER=google and Google OAuth credentials first',
      );
    }
    return c.json({ url: googleAuthUrl(await signState(businessIdOf(c.get('user')))) });
  })
  .post('/google/disconnect', requireOwner, async (c) => {
    await db()
      .delete(calendarConnections)
      .where(eq(calendarConnections.businessId, businessIdOf(c.get('user'))));
    return c.body(null, 204);
  });
