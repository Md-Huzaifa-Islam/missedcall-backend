import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../src/db/client.js';
import { closeRedis } from '../src/lib/redis.js';
import { call, resetDb } from './helpers.js';

beforeEach(resetDb);
afterAll(async () => {
  await closeDb();
  await closeRedis();
});

describe('health', () => {
  it('reports liveness and readiness with provider modes', async () => {
    expect((await call('GET', '/api/health')).body).toEqual({ status: 'ok' });
    const ready = await call('GET', '/api/ready');
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      database: 'up',
      redis: 'up',
      providers: { telephony: 'mock', llm: 'mock', calendar: 'internal', email: 'mock' },
      simulator: true,
    });
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const res = await call('GET', '/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('auth', () => {
  it('registers, logs in and returns the current user', async () => {
    const reg = await call('POST', '/api/auth/register', {
      json: { email: 'Owner@Example.com', password: 'Secret123!', name: 'Owner' },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.user).toMatchObject({
      email: 'owner@example.com',
      role: 'OWNER',
      businessId: null,
    });

    const login = await call('POST', '/api/auth/login', {
      json: { email: 'owner@example.com', password: 'Secret123!' },
    });
    expect(login.status).toBe(200);
    const me = await call('GET', '/api/auth/me', { token: login.body.token });
    expect(me.body.user.email).toBe('owner@example.com');
  });

  it('rejects a wrong password, a duplicate email and a missing token', async () => {
    await call('POST', '/api/auth/register', {
      json: { email: 'a@b.co', password: 'Secret123!', name: 'A' },
    });
    expect(
      (await call('POST', '/api/auth/login', { json: { email: 'a@b.co', password: 'nope' } }))
        .status,
    ).toBe(401);
    expect(
      (
        await call('POST', '/api/auth/register', {
          json: { email: 'a@b.co', password: 'Secret123!', name: 'A' },
        })
      ).status,
    ).toBe(409);
    expect((await call('GET', '/api/auth/me')).status).toBe(401);
    expect((await call('GET', '/api/auth/me', { token: 'garbage' })).status).toBe(401);
  });

  it('validates input with field-level issues', async () => {
    const res = await call('POST', '/api/auth/register', {
      json: { email: 'x', password: 'short', name: '' },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual([
      'email',
      'name',
      'password',
    ]);
  });
});
