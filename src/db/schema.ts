import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { AgentState } from '../server/agent/state.js';

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const userRole = pgEnum('user_role', ['OWNER', 'STAFF']);
export const businessType = pgEnum('business_type', ['CLINIC', 'SALON', 'PLUMBER', 'OTHER']);
export const tone = pgEnum('tone', ['FRIENDLY', 'PROFESSIONAL']);
export const conversationStatus = pgEnum('conversation_status', [
  'ACTIVE',
  'BOOKED',
  'NEEDS_HUMAN',
  'CLOSED',
]);
export const conversationMode = pgEnum('conversation_mode', ['AI', 'HUMAN']);
/** SMS: texting after a missed call. VOICE: a phone call answered by the voice agent (Vapi). */
export const conversationChannel = pgEnum('conversation_channel', ['SMS', 'VOICE']);
export const callKind = pgEnum('call_kind', ['MISSED', 'VOICE_AGENT']);
export const messageDirection = pgEnum('message_direction', ['IN', 'OUT']);
export const messageSender = pgEnum('message_sender', ['CUSTOMER', 'AI', 'HUMAN', 'SYSTEM']);
export const bookingStatus = pgEnum('booking_status', ['CONFIRMED', 'CANCELLED', 'COMPLETED']);
export const bookingSource = pgEnum('booking_source', ['AI', 'MANUAL']);

export const users = pgTable('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  businessId: uuid('business_id'),
  role: userRole('role').notNull().default('OWNER'),
  createdAt: createdAt(),
});

export const businesses = pgTable('businesses', {
  id: id(),
  name: text('name').notNull(),
  type: businessType('type').notNull().default('OTHER'),
  timezone: text('timezone').notNull(),
  phoneNumber: text('phone_number').notNull().unique(),
  address: text('address').notNull().default(''),
  tone: tone('tone').notNull().default('FRIENDLY'),
  language: text('language').notNull().default('en'),
  greetingTemplate: text('greeting_template').notNull(),
  about: text('about').notNull().default(''),
  ownerUserId: uuid('owner_user_id').references(() => users.id),
  notifyEmail: text('notify_email'),
  /** Real-Twilio mode: incoming calls ring this phone first; unanswered calls become missed calls. */
  forwardToNumber: text('forward_to_number'),
  onboardedAt: timestamp('onboarded_at', { withTimezone: true }),
  createdAt: createdAt(),
});

/** Weekday follows ISO: 1 = Monday … 7 = Sunday. Times are local "HH:MM". No row = closed. */
export const openingHours = pgTable(
  'opening_hours',
  {
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    weekday: smallint('weekday').notNull(),
    open: text('open').notNull(),
    close: text('close').notNull(),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.weekday] })],
);

export const staff = pgTable(
  'staff',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('staff_business_idx').on(t.businessId)],
);

export const staffHours = pgTable(
  'staff_hours',
  {
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staff.id, { onDelete: 'cascade' }),
    weekday: smallint('weekday').notNull(),
    start: text('start').notNull(),
    end: text('end').notNull(),
  },
  (t) => [primaryKey({ columns: [t.staffId, t.weekday] })],
);

export const services = pgTable(
  'services',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    durationMin: integer('duration_min').notNull(),
    priceCents: integer('price_cents').notNull(),
    bufferMin: integer('buffer_min').notNull().default(0),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('services_business_idx').on(t.businessId)],
);

export const serviceStaff = pgTable(
  'service_staff',
  {
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staff.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.serviceId, t.staffId] })],
);

export const faqs = pgTable(
  'faqs',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    answer: text('answer').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('faqs_business_idx').on(t.businessId)],
);

export const customers = pgTable(
  'customers',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    phone: text('phone').notNull(),
    name: text('name'),
    optedOut: boolean('opted_out').notNull().default(false),
    optedOutAt: timestamp('opted_out_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('customers_business_phone_uq').on(t.businessId, t.phone)],
);

export const conversations = pgTable(
  'conversations',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    status: conversationStatus('status').notNull().default('ACTIVE'),
    mode: conversationMode('mode').notNull().default('AI'),
    channel: conversationChannel('channel').notNull().default('SMS'),
    state: jsonb('state')
      .$type<AgentState>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    intent: text('intent'),
    agentTurns: integer('agent_turns').notNull().default(0),
    needsHumanReason: text('needs_human_reason'),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('conversations_business_last_idx').on(t.businessId, t.lastMessageAt),
    index('conversations_customer_idx').on(t.customerId, t.lastMessageAt),
  ],
);

export const calls = pgTable(
  'calls',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    providerCallSid: text('provider_call_sid').unique(),
    kind: callKind('kind').notNull().default('MISSED'),
    status: text('status').notNull(),
    /** Voice-agent calls: filled from the provider's end-of-call report. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endedReason: text('ended_reason'),
    durationSec: integer('duration_sec'),
    recordingUrl: text('recording_url'),
    summary: text('summary'),
    /** Milliseconds from the missed call to the greeting SMS being handed to the provider. */
    firstResponseMs: integer('first_response_ms'),
    createdAt: createdAt(),
  },
  (t) => [index('calls_business_created_idx').on(t.businessId, t.createdAt)],
);

export const messages = pgTable(
  'messages',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    direction: messageDirection('direction').notNull(),
    sender: messageSender('sender').notNull(),
    body: text('body').notNull(),
    /** Provider message SID; unique so a re-delivered webhook is processed once. */
    providerSid: text('provider_sid').unique(),
    deliveryStatus: text('delivery_status'),
    createdAt: createdAt(),
  },
  (t) => [index('messages_conversation_idx').on(t.conversationId, t.createdAt)],
);

export const agentSteps = pgTable(
  'agent_steps',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    intent: text('intent'),
    toolName: text('tool_name'),
    toolArgs: jsonb('tool_args'),
    toolResult: jsonb('tool_result'),
    latencyMs: integer('latency_ms').notNull().default(0),
    model: text('model').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('agent_steps_conversation_idx').on(t.conversationId, t.createdAt)],
);

export const bookings = pgTable(
  'bookings',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id),
    staffId: uuid('staff_id')
      .notNull()
      .references(() => staff.id),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    /** endsAt + the service buffer: the staff member is busy until then (exclusion constraint). */
    blockedUntil: timestamp('blocked_until', { withTimezone: true }).notNull(),
    status: bookingStatus('status').notNull().default('CONFIRMED'),
    source: bookingSource('source').notNull().default('AI'),
    customerName: text('customer_name').notNull(),
    notes: text('notes'),
    /** Price at booking time, for recovered-revenue reporting. */
    priceCents: integer('price_cents').notNull(),
    externalEventId: text('external_event_id'),
    reminderSentAt: timestamp('reminder_sent_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('bookings_business_starts_idx').on(t.businessId, t.startsAt),
    index('bookings_customer_idx').on(t.customerId),
  ],
);

export const callbacks = pgTable(
  'callbacks',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id').references(() => conversations.id, {
      onDelete: 'set null',
    }),
    reason: text('reason').notNull(),
    preferredTime: text('preferred_time').notNull(),
    done: boolean('done').notNull().default(false),
    doneAt: timestamp('done_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('callbacks_business_idx').on(t.businessId, t.createdAt)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    link: text('link'),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('notifications_business_idx').on(t.businessId, t.createdAt)],
);

export const dailySummaries = pgTable(
  'daily_summaries',
  {
    id: id(),
    businessId: uuid('business_id')
      .notNull()
      .references(() => businesses.id, { onDelete: 'cascade' }),
    /** Business-local date (YYYY-MM-DD) the summary covers. */
    localDate: text('local_date').notNull(),
    payload: jsonb('payload').notNull(),
    emailedTo: text('emailed_to'),
    sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('daily_summaries_business_date_uq').on(t.businessId, t.localDate)],
);

export const calendarConnections = pgTable('calendar_connections', {
  businessId: uuid('business_id')
    .primaryKey()
    .references(() => businesses.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull().default('google'),
  accountEmail: text('account_email'),
  calendarId: text('calendar_id').notNull().default('primary'),
  /** AES-256-GCM encrypted OAuth tokens. */
  accessTokenEnc: text('access_token_enc').notNull(),
  refreshTokenEnc: text('refresh_token_enc'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

/** Mock telephony: every SMS that would have gone through Twilio. Drives the simulator. */
export const devMessages = pgTable(
  'dev_messages',
  {
    id: id(),
    fromNumber: text('from_number').notNull(),
    toNumber: text('to_number').notNull(),
    body: text('body').notNull(),
    direction: messageDirection('direction').notNull(),
    providerSid: text('provider_sid').notNull().unique(),
    createdAt: createdAt(),
  },
  (t) => [index('dev_messages_pair_idx').on(t.fromNumber, t.toNumber, t.createdAt)],
);

/** Mock email provider: rendered emails, shown on /dev/inbox. */
export const devEmails = pgTable(
  'dev_emails',
  {
    id: id(),
    toAddress: text('to_address').notNull(),
    subject: text('subject').notNull(),
    html: text('html').notNull(),
    text: text('text').notNull(),
    tag: text('tag'),
    createdAt: createdAt(),
  },
  (t) => [index('dev_emails_created_idx').on(t.createdAt)],
);
