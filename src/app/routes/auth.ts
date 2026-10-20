import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';

import { config } from '../../config.js';
import { db } from '../../db/client.js';
import { users } from '../../db/schema.js';
import {
  checkPassword,
  hashPassword,
  requireAuth,
  signToken,
  type AppEnv,
  type AuthUser,
} from '../auth.js';
import { body, conflict, HttpError } from '../http.js';
import { rateLimit } from '../rate-limit.js';

const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1).max(200) });
const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(100),
});

const publicUser = (u: AuthUser) => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  businessId: u.businessId,
});

const limiter = rateLimit('login', () => config().LOGIN_RATE_LIMIT_PER_MINUTE);

export const authRoutes = new Hono<AppEnv>()
  .post('/login', limiter, async (c) => {
    const input = await body(c, loginSchema);
    const [user] = await db()
      .select()
      .from(users)
      .where(eq(users.email, input.email.toLowerCase()));
    // Compare against a dummy hash when the user is unknown, so timing doesn't reveal accounts.
    const ok = await checkPassword(
      input.password,
      user?.passwordHash ?? '$2b$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv',
    );
    if (!user || !ok)
      throw new HttpError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    return c.json({ token: await signToken(user), user: publicUser(user) });
  })
  .post('/register', limiter, async (c) => {
    const input = await body(c, registerSchema);
    const email = input.email.toLowerCase();
    const [created] = await db()
      .insert(users)
      .values({
        email,
        name: input.name,
        passwordHash: await hashPassword(input.password),
        role: 'OWNER',
      })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!created) throw conflict('An account with this email already exists');
    return c.json({ token: await signToken(created), user: publicUser(created) }, 201);
  })
  .get('/me', requireAuth, (c) => c.json({ user: publicUser(c.get('user')) }));
