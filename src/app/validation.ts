import { DateTime } from 'luxon';
import { z } from 'zod';

import { normalizePhone } from '../lib/phone.js';

export const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24 h)');
export const weekday = z.number().int().min(1).max(7);

export const timezoneSchema = z
  .string()
  .refine((tz) => DateTime.local().setZone(tz).isValid, 'Unknown timezone');

export const phoneSchema = z.string().transform((v, ctx) => {
  const p = normalizePhone(v);
  if (!p)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Enter a phone number like +1 555 123 4567',
    });
  return p ?? '';
});

const ordered = (a: string, b: string) => a < b;

export const openingHoursSchema = z
  .array(
    z
      .object({ weekday, open: hhmm, close: hhmm })
      .refine((h) => ordered(h.open, h.close), 'Closing time must be after opening time'),
  )
  .refine(
    (rows) => new Set(rows.map((r) => r.weekday)).size === rows.length,
    'One row per weekday',
  );

export const staffHoursSchema = z
  .array(
    z
      .object({ weekday, start: hhmm, end: hhmm })
      .refine((h) => ordered(h.start, h.end), 'End must be after start'),
  )
  .refine(
    (rows) => new Set(rows.map((r) => r.weekday)).size === rows.length,
    'One row per weekday',
  );

export const businessFields = z.object({
  name: z.string().trim().min(2).max(80),
  type: z.enum(['CLINIC', 'SALON', 'PLUMBER', 'OTHER']),
  timezone: timezoneSchema,
  address: z.string().trim().max(200).default(''),
  tone: z.enum(['FRIENDLY', 'PROFESSIONAL']).default('FRIENDLY'),
  language: z.string().trim().min(2).max(10).default('en'),
  greetingTemplate: z.string().trim().max(320).optional(),
  about: z.string().trim().max(2000).default(''),
  notifyEmail: z.string().email().nullable().optional(),
  forwardToNumber: phoneSchema.nullable().optional(),
});

export const serviceFields = z.object({
  name: z.string().trim().min(1).max(80),
  durationMin: z
    .number()
    .int()
    .min(5)
    .max(8 * 60),
  priceCents: z.number().int().min(0).max(10_000_000),
  bufferMin: z.number().int().min(0).max(240).default(0),
  active: z.boolean().default(true),
});

export const faqFields = z.object({
  question: z.string().trim().min(3).max(300),
  answer: z.string().trim().min(1).max(1000),
});
