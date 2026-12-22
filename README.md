# MissedCall AI — backend

**An AI receptionist for local businesses.** When a clinic, salon or plumber misses a call,
MissedCall AI texts the caller within seconds, holds a natural SMS conversation, answers questions
from the business's own data, books appointments into the calendar, sends a reminder the day
before and emails the owner a daily summary. It can also **answer the phone itself**: a live
voice agent (through Vapi) runs the same booking agent and guardrails on the call.

> _I built an AI receptionist that recovers missed calls automatically, with a booking agent that
> can't double-book or make up prices._

This repo is the API, the background worker, the tool-calling agent, the availability engine and
the provider integrations (Twilio, OpenAI/Claude, Google Calendar, Resend). The web app and Phone
Simulator are in [`missedcall-frontend`](https://github.com/Md-Huzaifa-Islam/missedcall-frontend).

> **Demo:** live URL and walkthrough GIF/video: TODO (owner). Everything below runs locally with
> zero API keys.

![Phone Simulator: a missed caller books a haircut; the panel shows the agent's validated tool calls](docs/screenshots/simulator.png)

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor Caller
    participant Twilio as Twilio (or Simulator)
    participant API as API (Hono)
    participant Q as Redis / BullMQ
    participant W as Worker
    participant Agent as Agent + LLM
    participant DB as Postgres
    actor Owner

    Caller->>Twilio: calls, nobody answers
    Twilio->>API: voice-status no-answer (signed webhook)
    API->>DB: Call + Conversation (reuse if < 30 min)
    API->>Q: greeting job (realtime queue)
    Q->>W: greeting
    W->>Twilio: "Sorry we missed your call…" SMS
    Caller->>Twilio: "Can I book a haircut tomorrow after 3?"
    Twilio->>API: inbound SMS (idempotent on MessageSid)
    API->>Q: agent-reply job
    Q->>W: agent-reply (per-conversation lock)
    W->>Agent: last 20 messages + state + business data
    Agent-->>W: tool call check_availability({serviceId, when})
    W->>DB: Zod-validate → parse date in business tz → free slots
    Agent-->>W: reply listing 5 options
    W->>W: price/policy guardrail check
    W->>Twilio: SMS reply
    Caller->>Twilio: "2" … "Sam" … "yes"
    W->>DB: create_booking: re-check + INSERT (exclusion constraint)
    W->>Q: reminder (24 h before), owner email, calendar mirror
    W->>Twilio: "You're booked!"
    W-->>Owner: dashboard notification + email
    Note over W,Caller: day before: reminder SMS · 7 PM: owner's daily summary
```

The agent **never writes to the database or calendar itself**. It can only call eight tools whose
arguments are validated with Zod on the server: `get_services`, `check_availability`,
`create_booking`, `reschedule_booking`, `cancel_booking`, `request_callback`,
`escalate_to_human` and `update_state` (intent + name). Every call is stored as an `AgentStep`
and shown in the dashboard and simulator.

## Voice agent (live calls)

One receptionist brain, two channels. With [Vapi](https://vapi.ai) connected, calls are answered
live: Vapi does the phone line, speech-to-text and text-to-speech, and calls this API as its
**custom LLM** (`POST /api/voice/vapi/b/:businessId/chat/completions`, OpenAI-compatible, streamed
or not). Each caller turn runs the same agent, tools and guardrails as SMS, so a phone booking is
checked against real availability, confirmed with "…, correct?" first, and can't contain a made-up
price.

- A call is a conversation with `channel = VOICE`; spoken replies are stored, never texted. Replies
  are worded for speech (short, no lists or links; numbered options become "Option 1: …").
- Vapi's end-of-call report (`POST /api/voice/vapi/events`, Bearer or HMAC-signed) stores the end
  reason, duration, recording link and summary. A booking made on the call is confirmed by SMS; a
  caller who hangs up before speaking gets the missed-call text.
- Requests are idempotent per call and per turn, so a Vapi retry gets the reply already given.
- Free demo: the web app's Phone Simulator has a **Voice call** mode (browser speech recognition
  and synthesis) that drives the same voice functions.

Setup: [`docs/vapi-setup.md`](docs/vapi-setup.md). Off unless `VAPI_SECRET` is set.

## Guardrails

| Rule                                     | How it is enforced                                                                                                                                                                                                                                                        | Proof                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **No double booking**                    | Postgres exclusion constraint: `EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, blocked_until) WITH &&) WHERE status = 'CONFIRMED'` ([migration](drizzle/0001_booking_guarantees.sql)). The service re-checks availability first; the constraint decides races. | 10 simultaneous bookings for one slot → exactly 1 succeeds; overlapping-with-buffer collisions; a raw SQL insert is rejected (`tests/bookings.test.ts`) |
| **No invented prices**                   | Every outgoing reply is scanned for money amounts; anything that isn't a service price or written in the FAQ/about text blocks the reply, which is replaced by a call-back offer. The blocked draft is logged. ([`guardrails.ts`](src/server/agent/guardrails.ts))        | Scripted model saying "a tattoo is $99" → blocked; mock asked about a tattoo → "I don't have a price" (`tests/guardrails.test.ts`, scenario 6)          |
| **No invented policies**                 | Sentences about refunds, fees, deposits, parking, insurance, policies… must be grounded in the business's own FAQ/about words, or the reply is blocked.                                                                                                                   | "Full refunds within 30 days" → blocked; the FAQ's own wording passes                                                                                   |
| **Confirm before acting**                | `create_booking` / `reschedule_booking` / `cancel_booking` first return `NEEDS_CONFIRMATION` and a summary. The action only runs when the same proposal was made in an earlier turn **and** the customer has replied since. A model can't book in the turn it asks.       | Scripted model calling `create_booking` twice in one turn → still not booked (`tests/guardrails.test.ts`)                                               |
| **Dates are understood, then confirmed** | chrono-node parses "tomorrow after 3", "next Friday", "3/4" on the business's wall clock; the interpretation is repeated back. Ambiguous ones ("next week", "3/4") are confirmed before any times are offered. DST-safe.                                                  | `tests/dates.test.ts`, scenario 9, DST availability tests                                                                                               |
| **Max 12 turns**                         | After 12 AI replies the conversation is handed to staff with a polite message.                                                                                                                                                                                            | Scenario 10                                                                                                                                             |
| **Human takeover**                       | `mode = HUMAN` stops the agent; replies are re-checked for takeover right before sending, so the AI never talks over staff. Hand-back resumes it.                                                                                                                         | `tests/conversations.test.ts`, frontend Playwright                                                                                                      |
| **Opt-out**                              | STOP / STOPALL / UNSUBSCRIBE / END / QUIT opt out immediately; START re-subscribes; opted-out numbers are never texted, even after a new missed call. "CANCEL" is deliberately _not_ an opt-out word here (callers use it for appointments).                              | Scenario 8                                                                                                                                              |
| **Bad tool calls**                       | Unknown tools, invalid arguments and other callers' booking ids return structured errors to the model; nothing runs. Provider errors hand the chat to staff.                                                                                                              | `tests/guardrails.test.ts`                                                                                                                              |
| **Prompt injection**                     | Business data and rules are in the system prompt; caller text is treated as data. The server-side checks above hold whatever the model is persuaded to say.                                                                                                               | —                                                                                                                                                       |

## Run it (Docker, zero API keys)

```bash
docker compose up -d --build --wait   # postgres :5440, redis :6390, api :4040, worker
pnpm seed                             # two demo businesses + 30 days of history
pnpm smoke                            # plays a caller end to end and prints timings
```

Then start [the web app](https://github.com/Md-Huzaifa-Islam/missedcall-frontend) (it joins the
`missedcall-net` network) and open <http://localhost:3040>. Logins: `owner@glowstudio.dev` /
`Demo1234!` and `owner@brightsmile.dev` / `Demo1234!`; the `/simulator` needs none.

The seed doesn't insert hand-written history: it **replays every conversation through the real
pipeline** (missed call → greeting → mock agent → validated tools → bookings) with the application
clock moved to when it happened. A run produces about 120 missed calls, 90 conversations and 55
bookings across **Glow Studio Salon** (3 staff, 6 services, New York) and **BrightSmile Dental**
(2 dentists, 4 services, Chicago).

Measured with `pnpm smoke` on the Docker stack (mock LLM, through Redis and the worker): greeting
SMS **86 ms** after the missed call; agent replies **59–155 ms** (clean-room run from fresh clones, 2026-10-21).

## Real providers

Every provider is behind an interface with a mock used by default (`src/server/providers`,
`src/server/agent/llm`). Switch with environment variables in `.env` (see
[`.env.example`](.env.example)); the API refuses to start with a provider selected but its keys
missing.

| Provider    | Variables                                                                                                                                                                           | Notes                                                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| LLM         | `LLM_PROVIDER=openai` + `OPENAI_API_KEY` (`OPENAI_MODEL`, default `gpt-4.1-mini`), or `LLM_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` (`ANTHROPIC_MODEL`, default `claude-opus-5-5`) | Same tools, same validation, same guardrails as the mock. Claude runs with low effort and server-side refusal fallbacks.      |
| Voice agent | `VAPI_SECRET` (+ optional `VAPI_HMAC_SECRET`, `VOICE_GREETING`), `PUBLIC_API_URL`                                                                                                   | [`docs/vapi-setup.md`](docs/vapi-setup.md). Answers calls live with the same agent; the simulator's Voice call needs no keys. |
| SMS / voice | `TELEPHONY_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `PUBLIC_API_URL`                                                                                            | Steps below. The simulator turns off in Twilio mode (`SIMULATOR_ENABLED` overrides).                                          |
| Calendar    | `CALENDAR_PROVIDER=google`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                                                                                              | Steps below.                                                                                                                  |
| Email       | `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`                                                                                                                             | `EMAIL_FROM` must be on a domain verified in Resend.                                                                          |

### Real Twilio, step by step

1. **Expose the API.** Twilio must reach your webhooks over HTTPS:
   `ngrok http 4040` → copy the `https://….ngrok-free.app` URL.
2. **Configure the backend** in `.env`:
   ```env
   TELEPHONY_PROVIDER=twilio
   TWILIO_ACCOUNT_SID=AC…
   TWILIO_AUTH_TOKEN=…
   PUBLIC_API_URL=https://your-subdomain.ngrok-free.app   # exact public URL: signatures are checked against it
   ```
   then `docker compose up -d` (the API restarts with the new settings).
3. **Buy a number** in the Twilio Console (Phone Numbers → Buy a number) with **Voice and SMS**.
   In the US, register it for A2P 10DLC (Messaging → Regulatory Compliance) before texting
   customers; unregistered traffic is filtered by carriers.
4. **Point the number at MissedCall AI** (Phone Numbers → Manage → Active numbers → your number):
   - _Voice → A call comes in_: **Webhook**, `POST`, `https://…/api/webhooks/twilio/voice`
   - _Voice → Call status changes_ (optional): `https://…/api/webhooks/twilio/voice-status`
   - _Messaging → A message comes in_: **Webhook**, `POST`, `https://…/api/webhooks/twilio/sms`

   The exact URLs are also on **Settings → Integrations** in the web app, with copy buttons.

5. **Set the business's number and forwarding.** The business's phone number in MissedCall AI must
   be the Twilio number (E.164, e.g. `+14155550123`; onboarding asks for it in Twilio mode). Put
   your real phone in **Settings → Business → Forward calls to**: incoming calls ring it for 20 s
   (`<Dial timeout="20">`), and only unanswered, busy or failed calls trigger the text. Without a
   forwarding number every call is treated as missed (the caller hears a short message and gets
   the text).
6. **Opt-out keywords.** Twilio answers STOP/START itself (Advanced Opt-Out), so the app stays
   silent on those (`TWILIO_HANDLES_OPT_OUT=true`) but still records them. Twilio's defaults also
   treat **CANCEL** as an opt-out; put the number in a Messaging Service and remove `CANCEL` from
   its opt-out keywords so customers can cancel appointments by text.
7. **Test it:** call the number from another phone and let it ring out. The text arrives within a
   few seconds; reply and watch the conversation in the dashboard. Every webhook is rejected with
   403 unless its `X-Twilio-Signature` matches (`tests/providers.test.ts` cross-checks our
   implementation against the official `twilio` library).

### Google Calendar, step by step

1. Google Cloud Console → create a project → enable the **Google Calendar API**.
2. OAuth consent screen: External, add scopes `calendar.events` and `calendar.freebusy`, add your
   account as a test user.
3. Credentials → OAuth client ID → **Web application**; authorised redirect URI:
   `{PUBLIC_API_URL}/api/integrations/google/callback` (shown on Settings → Integrations).
4. `.env`: `CALENDAR_PROVIDER=google`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`; restart.
5. Web app → Settings → Integrations → **Connect Google Calendar**.

Bookings stay in Postgres (that's what makes double booking impossible). With Google connected,
busy times in the owner's calendar (`freeBusy`) are respected for every staff member, and each
booking is mirrored as a _transparent_ event (so our own events never block other staff), updated
on reschedule and deleted on cancel. OAuth tokens are stored AES-256-GCM encrypted and refreshed
automatically.

## API

Base path `/api`. Owner routes need `Authorization: Bearer <token>` from `POST /api/auth/login`
(the web app does this through Auth.js).

| Area                                        | Endpoints                                                                                                                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Webhooks (Twilio-signed)                    | `POST /webhooks/twilio/voice`, `/voice-status`, `/sms`, `/message-status`                                                                                                                            |
| Simulator (mock mode, public, rate-limited) | `GET /simulator/businesses`, `POST /simulator/call`, `POST /simulator/sms`, `GET /simulator/thread?businessId=&phone=`, `POST /simulator/voice/start`, `/voice/:callId/say`, `/voice/:callId/hangup` |
| Voice agent (Vapi, when `VAPI_SECRET` set)  | `POST /voice/vapi/b/:businessId/chat/completions` (custom LLM), `POST /voice/vapi/events` (server events), `GET /voice/vapi/assistant` (owner)                                                       |
| Conversations                               | `GET/POST /conversations`, `GET /conversations/:id`, `POST /conversations/:id/takeover`, `/handback`, `/reply`, `/close`                                                                             |
| Settings                                    | `GET/PATCH /business`, `GET/PUT /hours`, CRUD `/services`, `/staff`, `/faqs`, `POST /onboarding`                                                                                                     |
| Bookings                                    | `GET/POST /bookings`, `PATCH /bookings/:id`, `POST /bookings/:id/cancel`, `/complete`, `GET /availability?serviceId=&from=&to=`                                                                      |
| Insights                                    | `GET /dashboard?range=7                                                                                                                                                                              | 30`, `GET /reports/summary?range=`, `GET /reports/daily`, `GET /callbacks`, `PATCH /callbacks/:id`, `GET /notifications` |
| Integrations                                | `GET /integrations`, `GET /integrations/google/connect`, `GET /integrations/google/callback`, `POST /integrations/google/disconnect`                                                                 |
| Dev (mock email)                            | `GET /dev/inbox`, `GET /dev/inbox/:id`, `POST /dev/daily-summary`                                                                                                                                    |
| Auth & health                               | `POST /auth/login`, `POST /auth/register`, `GET /auth/me`, `GET /health`, `GET /ready`                                                                                                               |

## Development

```bash
pnpm install
docker compose up -d postgres redis
cp .env.example .env
pnpm dev            # API on :4040 (applies migrations)
pnpm dev:worker     # worker
pnpm seed:local
pnpm lint && pnpm typecheck && pnpm test    # 100 tests; uses DB missedcall_test + Redis db 1
```

Tests (Vitest, real Postgres + Redis): the 10 agent scenarios from the spec written as
conversation scripts (`tests/agent-scenarios/`), guardrails against a scripted misbehaving model,
availability incl. DST, date parsing, the concurrency test, webhooks/idempotency/signatures,
provider request shapes, every API area with tenant isolation, and a run through real BullMQ
queues and workers. CI runs lint, typecheck, tests, the build and a full Docker boot.

More: [`docs/architecture.md`](docs/architecture.md) · [`DECISIONS.md`](DECISIONS.md) ·
[`PROGRESS.md`](PROGRESS.md) · [`docs/CHECKLIST.md`](docs/CHECKLIST.md) ·
[`docs/portfolio.md`](docs/portfolio.md)

## Stack

Node 24, TypeScript, Hono, Drizzle ORM + PostgreSQL 16 (`btree_gist`), BullMQ + Redis, Zod,
chrono-node, Luxon, official Anthropic SDK, OpenAI/Twilio/Google/Resend over HTTPS, Vitest,
Docker Compose, GitHub Actions.
