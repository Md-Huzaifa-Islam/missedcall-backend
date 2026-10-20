import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

import { INTENTS } from './state.js';
import type { ToolSpec } from './llm/types.js';

const isoDate = z.string().datetime({ offset: true });

/** Arguments of every tool the model can call. Validated server-side before anything runs. */
export const TOOL_ARGS = {
  get_services: z.object({}).strict(),
  check_availability: z
    .object({
      serviceId: z.string().uuid(),
      when: z
        .string()
        .max(120)
        .optional()
        .describe(
          "The caller's own words for the date/time, e.g. 'tomorrow after 3'. Parsed server-side.",
        ),
      dateFrom: isoDate
        .optional()
        .describe('ISO start of the window (use instead of `when` once confirmed).'),
      dateTo: isoDate.optional(),
      staffId: z.string().uuid().optional(),
    })
    .strict()
    .refine((a) => a.when || a.dateFrom, { message: 'Give `when` or `dateFrom`' }),
  create_booking: z
    .object({
      serviceId: z.string().uuid(),
      slotStart: isoDate,
      staffId: z.string().uuid(),
      customerName: z.string().trim().min(1).max(80),
      notes: z.string().max(300).optional(),
    })
    .strict(),
  reschedule_booking: z.object({ bookingId: z.string().uuid(), newSlotStart: isoDate }).strict(),
  cancel_booking: z.object({ bookingId: z.string().uuid() }).strict(),
  request_callback: z
    .object({
      reason: z.string().trim().min(1).max(300),
      preferredTime: z.string().trim().min(1).max(120),
    })
    .strict(),
  escalate_to_human: z.object({ reason: z.string().trim().min(1).max(300) }).strict(),
  update_state: z
    .object({
      intent: z.enum(INTENTS).optional(),
      customerName: z.string().trim().min(1).max(80).optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof TOOL_ARGS;
export type ToolArgs<N extends ToolName> = z.infer<(typeof TOOL_ARGS)[N]>;

const DESCRIPTIONS: Record<ToolName, string> = {
  get_services: 'List the active services with price, duration and which staff perform them.',
  check_availability:
    "Find up to 5 open slots for a service. Pass the caller's words in `when`; the server parses them in the business timezone and returns `interpreted` (say it back to the caller). If `needsConfirmation` is returned, ask the caller to confirm that interpretation before offering times.",
  create_booking:
    'Book a slot. The first call returns NEEDS_CONFIRMATION with a summary: ask the caller to confirm it. After the caller says yes, call again with the same arguments to book. Availability is re-checked atomically.',
  reschedule_booking:
    "Move one of the caller's upcoming bookings. Same two-step confirmation as create_booking.",
  cancel_booking:
    "Cancel one of the caller's upcoming bookings. Same two-step confirmation as create_booking.",
  request_callback: 'Ask staff to phone the caller back.',
  escalate_to_human:
    'Hand the conversation to staff (the caller asked for a person, or you cannot help).',
  update_state: "Record the caller's intent and name as you learn them.",
};

export const TOOL_SPECS: ToolSpec[] = (Object.keys(TOOL_ARGS) as ToolName[]).map((name) => {
  const schema = TOOL_ARGS[name];
  const json = zodToJsonSchema(schema, { target: 'openApi3', $refStrategy: 'none' }) as Record<
    string,
    unknown
  >;
  delete json.$schema;
  return { name, description: DESCRIPTIONS[name], parameters: json };
});

export const isToolName = (name: string): name is ToolName => name in TOOL_ARGS;
