import { TEST_DATABASE_URL, TEST_REDIS_URL } from './test-env.js';

Object.assign(process.env, {
  NODE_ENV: 'test',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  JWT_SECRET: 'test-secret-test-secret-test-secret-0123',
  QUEUE_PREFIX: `mctest${process.pid}`,
  APP_URL: 'http://localhost:3040',
  PUBLIC_API_URL: 'https://api.example.test',
  TELEPHONY_PROVIDER: 'mock',
  LLM_PROVIDER: 'mock',
  CALENDAR_PROVIDER: 'internal',
  EMAIL_PROVIDER: 'mock',
  LOGIN_RATE_LIMIT_PER_MINUTE: '1000',
  SIMULATOR_RATE_LIMIT_PER_MINUTE: '1000',
});
