import { and, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { DateTime } from 'luxon';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { businesses, dailySummaries, devEmails, users } from '../../db/schema.js';
import { sendDailySummary } from '../../server/reports.js';
import { businessIdOf, requireAuth, type AppEnv } from '../auth.js';
import { HttpError, notFound } from '../http.js';

/** Addresses that belong to the signed-in user's business (the dev inbox shows only these). */
async function inboxAddresses(businessId: string): Promise<string[]> {
  const [b] = await db()
    .select({ notify: businesses.notifyEmail, owner: businesses.ownerUserId })
    .from(businesses)
    .where(eq(businesses.id, businessId));
  const owners = await db()
    .select({ email: users.email })
    .from(users)
    .where(eq(users.businessId, businessId));
  return [
    ...new Set([b?.notify, ...owners.map((o) => o.email)].filter((e): e is string => Boolean(e))),
  ];
}

/** Mock-mode helpers: the dev inbox (spec §7 `/dev/inbox`) and an on-demand daily summary. */
export const devRoutes = new Hono<AppEnv>()
  .use('*', async (_c, next) => {
    if (config().EMAIL_PROVIDER !== 'mock')
      throw new HttpError(
        404,
        'NOT_FOUND',
        'The dev inbox is only available with the mock email provider',
      );
    await next();
  })
  .use('*', requireAuth)
  .get('/inbox', async (c) => {
    const addresses = await inboxAddresses(businessIdOf(c.get('user')));
    const rows = addresses.length
      ? await db()
          .select({
            id: devEmails.id,
            toAddress: devEmails.toAddress,
            subject: devEmails.subject,
            tag: devEmails.tag,
            createdAt: devEmails.createdAt,
          })
          .from(devEmails)
          .where(inArray(devEmails.toAddress, addresses))
          .orderBy(desc(devEmails.createdAt))
          .limit(100)
      : [];
    return c.json({ emails: rows });
  })
  .get('/inbox/:id', async (c) => {
    const addresses = await inboxAddresses(businessIdOf(c.get('user')));
    const [row] = await db()
      .select()
      .from(devEmails)
      .where(
        and(
          eq(devEmails.id, c.req.param('id')),
          inArray(devEmails.toAddress, addresses.length ? addresses : ['']),
        ),
      );
    if (!row) throw notFound('Email');
    return c.json({ email: row });
  })
  /** Sends today's summary now (re-sending replaces today's report). */
  .post('/daily-summary', async (c) => {
    const businessId = businessIdOf(c.get('user'));
    const [b] = await db()
      .select({ timezone: businesses.timezone })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    const today = DateTime.now().setZone(b!.timezone).toISODate()!;
    await db()
      .delete(dailySummaries)
      .where(and(eq(dailySummaries.businessId, businessId), eq(dailySummaries.localDate, today)));
    await sendDailySummary(businessId, today);
    return c.json({ sent: true, localDate: today }, 201);
  });
