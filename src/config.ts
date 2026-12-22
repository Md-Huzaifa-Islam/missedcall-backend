import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(4040),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  /** Public URL of the web app (links in emails and SMS). */
  APP_URL: z.string().url().default('http://localhost:3040'),
  /** Public URL of this API as Twilio sees it (signature validation uses the exact URL). */
  PUBLIC_API_URL: z.string().url().default('http://localhost:4040'),
  CORS_ORIGINS: z.string().default('http://localhost:3040'),
  QUEUE_PREFIX: z.string().default('mc'),

  TELEPHONY_PROVIDER: z.enum(['mock', 'twilio']).default('mock'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  /** Twilio's Advanced Opt-Out answers STOP/START itself, so we stay silent on those keywords. */
  TWILIO_HANDLES_OPT_OUT: bool.default('true'),

  LLM_PROVIDER: z.enum(['mock', 'openai', 'anthropic']).default('mock'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),

  CALENDAR_PROVIDER: z.enum(['internal', 'google']).default('internal'),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),

  EMAIL_PROVIDER: z.enum(['mock', 'resend']).default('mock'),
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('MissedCall AI <notifications@missedcall.dev>'),

  /** Minutes without a reply before the single follow-up nudge (0 disables it). */
  FOLLOW_UP_MINUTES: z.coerce.number().int().min(0).default(30),
  /** Local hour at which the daily summary goes out. */
  DAILY_SUMMARY_HOUR: z.coerce.number().int().min(0).max(23).default(19),
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(10),
  SIMULATOR_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(60),
  /** Enables /api/simulator/* and /api/dev/* (on by default in mock telephony mode). */
  SIMULATOR_ENABLED: bool.optional(),
  /**
   * Voice agent (Vapi). Set to turn on /api/voice/vapi/*: Vapi sends it as a Bearer token on
   * custom-LLM requests (and on server events unless VAPI_HMAC_SECRET is set).
   */
  VAPI_SECRET: z.string().min(24, 'VAPI_SECRET must be at least 24 characters').optional(),
  /** Optional: verify Vapi server events by HMAC signature instead of the Bearer token. */
  VAPI_HMAC_SECRET: z.string().min(16).optional(),
  /** Spoken greeting for voice calls; {business} is replaced with the business name. */
  VOICE_GREETING: z.string().optional(),
});

export type Config = z.infer<typeof schema> & { simulatorEnabled: boolean };

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const c = parsed.data;
  if (c.TELEPHONY_PROVIDER === 'twilio' && (!c.TWILIO_ACCOUNT_SID || !c.TWILIO_AUTH_TOKEN)) {
    throw new Error('TELEPHONY_PROVIDER=twilio needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN');
  }
  if (c.LLM_PROVIDER === 'openai' && !c.OPENAI_API_KEY)
    throw new Error('LLM_PROVIDER=openai needs OPENAI_API_KEY');
  if (c.LLM_PROVIDER === 'anthropic' && !c.ANTHROPIC_API_KEY) {
    throw new Error('LLM_PROVIDER=anthropic needs ANTHROPIC_API_KEY');
  }
  if (c.CALENDAR_PROVIDER === 'google' && (!c.GOOGLE_CLIENT_ID || !c.GOOGLE_CLIENT_SECRET)) {
    throw new Error('CALENDAR_PROVIDER=google needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET');
  }
  if (c.EMAIL_PROVIDER === 'resend' && !c.RESEND_API_KEY)
    throw new Error('EMAIL_PROVIDER=resend needs RESEND_API_KEY');
  return { ...c, simulatorEnabled: c.SIMULATOR_ENABLED ?? c.TELEPHONY_PROVIDER === 'mock' };
}

let cached: Config | undefined;

export function config(): Config {
  cached ??= load();
  return cached;
}

/** Tests change env between files; this forces a re-read. */
export function resetConfig(): void {
  cached = undefined;
}
