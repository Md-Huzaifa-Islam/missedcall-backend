import bcrypt from 'bcryptjs';
import { createMiddleware } from 'hono/factory';
import { jwtVerify, SignJWT } from 'jose';

import { eq } from 'drizzle-orm';

import { config } from '../config.js';
import { db } from '../db/client.js';
import { users } from '../db/schema.js';
import { HttpError } from './http.js';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'OWNER' | 'STAFF';
  businessId: string | null;
}

export type AppEnv = { Variables: { user: AuthUser; requestId: string } };

const secret = () => new TextEncoder().encode(config().JWT_SECRET);
const TOKEN_TTL = '12h';

export async function signToken(user: AuthUser): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(TOKEN_TTL)
    .setIssuer('missedcall-api')
    .sign(secret());
}

/** Verifies the token and loads the user, so business membership and role are always current. */
export async function verifyToken(token: string): Promise<AuthUser | null> {
  const { payload } = await jwtVerify(token, secret(), {
    issuer: 'missedcall-api',
    algorithms: ['HS256'],
  });
  if (!payload.sub) return null;
  const [row] = await db()
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      businessId: users.businessId,
    })
    .from(users)
    .where(eq(users.id, payload.sub));
  return row ?? null;
}

export const hashPassword = (password: string) => bcrypt.hash(password, 10);
export const checkPassword = (password: string, hash: string) => bcrypt.compare(password, hash);

/** Bearer-token auth. The web app keeps the token inside its Auth.js session and forwards it. */
export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in required');
  const user = await verifyToken(token).catch(() => null);
  if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Session expired, sign in again');
  c.set('user', user);
  await next();
});

/** The user's business id, or 409 when onboarding hasn't created one yet. */
export function businessIdOf(user: AuthUser): string {
  if (!user.businessId) throw new HttpError(409, 'ONBOARDING_REQUIRED', 'Finish onboarding first');
  return user.businessId;
}

export const requireOwner = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get('user').role !== 'OWNER') throw new HttpError(403, 'FORBIDDEN', 'Owner role required');
  await next();
});
