# MissedCall AI: AI Receptionist for Local Businesses
> Build spec and PRD. Place this file in an empty repo as `SPEC.md`.

---

## 0. Prompts

### Master Prompt (paste into Claude Code)
```
You are a senior full-stack engineer experienced with telephony and LLM agents. Read SPEC.md in this repository completely before writing any code.

Build the entire MissedCall AI project exactly as specified, following the phases in section 12 (Build Plan) in order.

Rules:
- Do not ask me questions. When something is ambiguous, choose the simplest production-sensible option and record it in DECISIONS.md.
- After each phase: install, lint, typecheck, tests. Fix every failure before moving on. Append to PROGRESS.md.
- Twilio, the LLM, Google Calendar and email must sit behind provider interfaces with mock implementations used by default. In mock mode, the "Phone Simulator" page (section 4.6) must let anyone play the role of a caller end-to-end, so the full demo works with `docker compose up` and zero API keys.
- The booking agent must use structured tool calling with server-side validation. The LLM never writes directly to the database or calendar.
- Never commit secrets. Provide a documented .env.example.
- Finish with every item in section 13 and the README in section 14.

Start now with Phase 1.
```

### Resume Prompt
```
Read SPEC.md, PROGRESS.md and DECISIONS.md. Continue from the next unfinished phase in section 12 with the same rules.
```

---

## 1. Product Overview
**One-liner:** When a clinic, salon or home-service business misses a call, MissedCall AI texts the caller within seconds, holds a natural SMS conversation, answers FAQs, books an appointment into the calendar, and gives the owner a daily summary.

**Portfolio story:** "Small businesses lose a large share of bookings to missed calls. I built an AI receptionist that recovers them automatically, with a booking agent that can't double-book or make up prices."

## 2. Tech Stack (fixed)
- **App:** Next.js 15 (App Router) full-stack with Route Handlers. TypeScript, Tailwind, shadcn/ui.
- **DB:** PostgreSQL + Drizzle ORM
- **Jobs:** BullMQ + Redis (delayed follow-ups, daily summary, reminders) in a `worker` process
- **Telephony:** `TelephonyProvider` with `TwilioProvider` (voice status webhook, inbound/outbound SMS, signature validation) and `MockTelephonyProvider`
- **LLM:** `LlmProvider` with OpenAI or Anthropic tool calling, and `MockLlmProvider` (a deterministic intent and slot-filling state machine that emits the same tool calls)
- **Calendar:** `CalendarProvider` with `GoogleCalendarProvider` (OAuth, freebusy, events.insert) and `InternalCalendarProvider` (DB-backed, the default)
- **Email:** `EmailProvider` with Resend or Mock (dev inbox page)
- **Auth:** Auth.js (credentials) for business owners
- **Infra:** Docker Compose (postgres, redis, web, worker), GitHub Actions CI. Optional `ngrok` instructions for real Twilio.
- **Tests:** Vitest, Playwright

## 3. Users
- **Business owner/staff:** configures the business, sees conversations, can take over a chat manually, sees bookings and reports.
- **Caller (customer):** interacts only via SMS (or the simulator).

Multi-business: one platform, many `Business` records, each with its own Twilio number (mock numbers in dev).

## 4. Features

### 4.1 Business Setup (onboarding wizard)
- Business name, type (clinic/salon/plumber/other), timezone, opening hours per weekday, address.
- **Services:** name, duration, price, buffer minutes, which staff can perform it.
- Staff with individual working hours.
- **FAQ knowledge:** Q&A pairs plus a free-text "about us". Injected into the agent prompt. The agent must answer prices and policies only from this data.
- Tone (friendly/professional), language, custom greeting template.
- Phone number assignment (mock: auto-generate +1555xxxxxxx).

### 4.2 Missed-Call Trigger
- The Twilio voice status callback (`no-answer`, `busy`, `failed`) or the mock "ring" creates a `Call` record.
- Within 10 s, send the greeting SMS: "Hi! Sorry we missed your call at {Business}. I'm the virtual assistant. How can I help? You can book, ask a question, or ask us to call you back."
- Dedup: the same caller within 30 minutes reuses the open conversation.
- Opt-out: STOP / UNSUBSCRIBE is honored immediately and stored. START re-subscribes.

### 4.3 Conversational Booking Agent
- **Intents:** `BOOK`, `RESCHEDULE`, `CANCEL`, `FAQ`, `CALLBACK_REQUEST`, `HUMAN`, `OTHER`.
- **Tools the LLM can call** (validated server-side with Zod):
  - `get_services()`
  - `check_availability({serviceId, dateFrom, dateTo, staffId?})` returns up to 5 slot options
  - `create_booking({serviceId, slotStart, staffId, customerName, notes?})`, which re-checks availability inside a transaction (no double-booking; unique constraint on staff + time range via an exclusion constraint or locking)
  - `reschedule_booking({bookingId, newSlotStart})`
  - `cancel_booking({bookingId})`
  - `request_callback({reason, preferredTime})`
  - `escalate_to_human({reason})`
- **Guardrails:**
  - The agent never states a price or policy that isn't in the business data.
  - Max 12 agent turns, then escalate.
  - Natural-language dates ("tomorrow after 3", "next Friday") are parsed in the business timezone with chrono-node, and the parse is confirmed back to the caller.
  - Always confirm before booking: "Haircut with Mia, Fri 14 Nov at 3:30 PM, correct?"
- Conversation memory: the last 20 messages plus a structured `state` (collected slots).
- On booking: confirmation SMS, owner notification (email + dashboard), reminder SMS 24 h before (delayed job).
- **Human takeover:** the owner clicks "Take over". The agent pauses for that conversation, and the owner replies from the dashboard. A "Hand back to AI" button resumes it.

### 4.4 Dashboard
- **Home KPIs (7/30 days):** missed calls, conversations started, response rate, bookings recovered, estimated recovered revenue (sum of service prices), avg first-response time.
- **Conversations inbox:** list with status (active, booked, needs human, closed) and a live chat thread (polling every 3 s, or SSE). Shows the detected intent and collected slots in a side panel.
- **Calendar view:** week and day views of bookings per staff member.
- **Callbacks list** with done/undone.

### 4.5 Daily Summary
At 7 PM business time, a worker sends an email: missed calls, bookings made, callbacks requested, unresolved conversations with links. Also visible on a `/reports` page.

### 4.6 Phone Simulator (demo-critical, mock mode)
- `/simulator`: pick a business, enter a fake caller number, click **"Call & miss"**.
- A phone-shaped UI receives the greeting SMS, and you type replies as the customer.
- Side panel shows "agent internals": intent, tool calls with arguments and results, state.
- Lets recruiters and clients try the product instantly.

## 5. Data Model (Drizzle)
```
Business(id, name, type, timezone, phoneNumber unique, address, tone, greetingTemplate, about, ownerUserId, createdAt)
User(id, email, passwordHash, name, businessId, role[OWNER,STAFF])
OpeningHours(businessId, weekday, open, close)
Staff(id, businessId, name, active) ; StaffHours(staffId, weekday, start, end)
Service(id, businessId, name, durationMin, priceCents, bufferMin, active) ; ServiceStaff(serviceId, staffId)
Faq(id, businessId, question, answer)
Customer(id, businessId, phone, name, optedOut bool, createdAt) unique(businessId, phone)
Call(id, businessId, customerId, providerCallSid, status, createdAt)
Conversation(id, businessId, customerId, status enum[ACTIVE,BOOKED,NEEDS_HUMAN,CLOSED], mode enum[AI,HUMAN], state jsonb, lastMessageAt)
Message(id, conversationId, direction[IN,OUT], sender[CUSTOMER,AI,HUMAN,SYSTEM], body, providerSid, createdAt)
AgentStep(id, conversationId, messageId, intent, toolName, toolArgs jsonb, toolResult jsonb, latencyMs, model, createdAt)
Booking(id, businessId, customerId, serviceId, staffId, startsAt, endsAt, status[CONFIRMED,CANCELLED,COMPLETED], source[AI,MANUAL], externalEventId)
  -- prevent overlap: EXCLUDE USING gist (staffId WITH =, tstzrange(startsAt,endsAt) WITH &&) WHERE status='CONFIRMED'
Callback(id, businessId, customerId, reason, preferredTime, done bool)
DevMessage / DevEmail tables for mock providers
```

## 6. API / Webhooks
- `POST /api/webhooks/twilio/voice-status`, `POST /api/webhooks/twilio/sms` (validate X-Twilio-Signature; reply with TwiML or async send)
- `POST /api/simulator/call`, `POST /api/simulator/sms`, `GET /api/simulator/thread?phone=`
- `GET/POST /api/conversations`, `POST /api/conversations/:id/takeover`, `/handback`, `/reply`
- CRUD `/api/services`, `/api/staff`, `/api/faqs`, `/api/hours`, `/api/bookings`, `/api/callbacks`
- `GET /api/availability?serviceId=&from=&to=`
- `GET /api/reports/summary?range=`
- Google OAuth connect/disconnect endpoints

## 7. Pages
`/login`, `/onboarding`, `/dashboard`, `/conversations`, `/conversations/[id]`, `/calendar`, `/callbacks`, `/settings/business`, `/settings/services`, `/settings/staff`, `/settings/faq`, `/settings/integrations`, `/reports`, `/simulator`, `/dev/inbox`, plus a marketing landing page `/` (hero, how it works, ROI calculator: missed calls/week × avg booking value).

## 8. Non-Functional
- First SMS within 10 s of a missed call. Agent reply within 4 s with real providers.
- Webhook signature validation. Idempotency on provider message SID.
- All times stored in UTC and displayed in the business timezone (tested around a DST boundary).
- PII minimization: no call recordings. Phone numbers are masked in logs.

## 9. Seed / Demo Data
`pnpm seed`:
- **Glow Studio Salon:** 3 staff, 6 services, FAQ about parking/cancellation/prices, owner `owner@glowstudio.dev` / `Demo1234!`.
- **BrightSmile Dental:** 2 dentists, 4 services.
- 30 days of history: about 120 missed calls, about 90 conversations (mix of booked, FAQ-only, callbacks, needs-human), about 55 bookings, so the KPIs look real.

## 10. Testing Requirements
- Agent scenario tests in mock mode, written as conversation scripts with expected tool calls:
  - Happy-path booking.
  - Requested slot taken, so alternatives are offered.
  - Reschedule.
  - Cancel.
  - FAQ answered from data.
  - Price question for a non-existent service, which must not invent a price.
  - "Talk to a human", which escalates.
  - STOP opt-out.
  - Ambiguous date, which gets confirmed.
  - Max-turn escalation.
- **Concurrency:** two simultaneous bookings for the same slot produce exactly one success (exclusion constraint test).
- Availability engine: opening hours, staff hours, buffers, existing bookings, timezone/DST.
- Twilio signature validation, and idempotent duplicate webhook.
- Playwright: simulator full booking, then the booking appears in the calendar and dashboard KPIs update.

## 11. Repo Structure
```
src/app (pages + api routes)  src/server (agent, tools, availability, providers, db)  src/worker
drizzle/  tests/agent-scenarios/  docs/architecture.md
docker-compose.yml  .env.example  .github/workflows/ci.yml
```

## 12. Build Plan
1. Scaffold Next.js, Drizzle, compose, worker, CI, auth.
2. Schema + migrations (exclusion constraint), seed.
3. Availability engine, plus tests (timezone/DST).
4. Provider interfaces and mocks (telephony, LLM, calendar, email).
5. Missed-call trigger, conversation handling, opt-out, plus tests.
6. Agent: tools, validation, guardrails, mock state machine, real LLM tool calling, plus scenario tests.
7. Booking/reschedule/cancel, reminders, notifications, concurrency test.
8. Dashboard, inbox with takeover, calendar, callbacks, reports, daily summary job.
9. Simulator page with agent-internals panel, onboarding wizard, settings.
10. Landing page with ROI calculator, Google Calendar + Twilio real-mode docs, Playwright, README.

## 13. Acceptance Checklist
- [ ] A full demo through `/simulator` works with zero API keys
- [ ] All 10 agent scenario tests pass
- [ ] Double-booking is impossible (proven by test)
- [ ] The agent never states prices or policies not in business data (tested)
- [ ] Human takeover pauses the AI, and hand-back resumes it
- [ ] Daily summary email visible in `/dev/inbox`
- [ ] Real Twilio setup documented step by step (number, webhooks, ngrok)
- [ ] CI green. README complete.

## 14. Portfolio Deliverables
**README:** GIF of the simulator conversation turning into a booking, mermaid sequence diagram (missed call → SMS → agent tools → booking → reminder), and a "Guardrails" section.

**Upwork title:** `MissedCall AI: AI Receptionist & SMS Booking Agent | Next.js, Twilio, OpenAI Tool Calling, Google Calendar`

**Case study:**
> **Problem:** Clinics and salons miss calls during busy hours, and those callers book with a competitor.
> **Approach:** Missed calls trigger an instant SMS from an AI agent that uses validated tool calls to check real availability and book appointments. It includes a no-double-booking database constraint, human takeover, reminders and daily owner reports.
> **Result:** Seeded demo shows __ bookings recovered from __ missed calls (≈$__ revenue). First response in under 10 s, and 10/10 guardrail scenarios pass.

**Loom script (70 s):** landing ROI calculator → simulator "Call & miss" → chat books a haircut (internals panel shows tool calls) → booking in calendar → try a fake price question, which is declined → owner takes over → dashboard KPIs.
