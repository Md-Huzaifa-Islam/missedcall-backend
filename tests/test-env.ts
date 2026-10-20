/** Test infrastructure: the compose Postgres/Redis (or CI services) on the default host ports. */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgresql://missedcall:missedcall@localhost:5440/missedcall_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6390/1';
