# Architecture

## Components

```mermaid
flowchart LR
    subgraph Browser
      W[Owner dashboard]:::ui
      S[Phone Simulator]:::ui
    end
    subgraph web["missedcall-frontend (Next.js)"]
      A[Auth.js credentials]
      P["/api/backend/* proxy<br/>(adds the API token)"]
    end
    subgraph api["missedcall-backend"]
      H[Hono API]
      WK[Worker]
    end
    T[(Twilio)]
    PG[(Postgres 16<br/>btree_gist)]
    R[(Redis<br/>BullMQ)]
    L[LLM: mock / OpenAI / Claude]
    G[Google Calendar]
    E[Resend / dev inbox]

    W & S --> P --> H
    A --> H
    T -- signed webhooks --> H
    H --> PG
    H -- jobs --> R --> WK
    WK --> PG
    WK --> L
    WK -- SMS --> T
    WK --> G
    WK --> E
    classDef ui fill:#e6f4f1,stroke:#0f8a7e
```

- **API** (`src/app`): Hono on Node. Validates input with Zod, returns `{ error: { code, message, details } }`, adds request ids, rate-limits login and simulator writes in Redis (so limits hold across replicas), applies migrations at startup.
- **Worker** (`src/worker`): two BullMQ queues so slow work never delays a reply. `realtime`: greeting, agent reply. `scheduled`: follow-up nudge, 24 h reminder, owner notification email, calendar mirror, the 5-minute daily-summary tick. Liveness is a Redis heartbeat key.
- **Domain** (`src/server`): availability engine, bookings, conversations, agent, providers, reports. Pure where possible (availability, dates, guardrails) so most logic is unit-tested without I/O.

## Data model

Drizzle schema in [`src/db/schema.ts`](../src/db/schema.ts) follows spec §5, plus `notifications`, `daily_summaries` (unique per business + local date), `calendar_connections` (encrypted OAuth tokens), `dev_messages` / `dev_emails` (mock providers) and a few extra columns: `bookings.blocked_until` (end + buffer, the range the exclusion constraint guards), `bookings.price_cents` (price at booking time, for revenue), `calls.first_response_ms`, `conversations.agent_turns` / `last_inbound_at` / `needs_human_reason`.

Guarantees the ORM can't express are in [`drizzle/0001_booking_guarantees.sql`](../drizzle/0001_booking_guarantees.sql): the exclusion constraint, time-order and positive-value CHECKs, weekday ranges.

## Flows

**Missed call.** Twilio's voice webhook (or the simulator) → `handleMissedCall`: business by called number, customer upsert, `Call` insert (unique on the call SID → duplicates ignored), reuse the caller's conversation if it was active in the last 30 minutes (no second greeting), otherwise a new conversation and a `greeting` job. The greeting job sends the SMS and stores `first_response_ms`, then schedules one follow-up nudge for callers who never reply. Opted-out callers get a `Call` row and nothing else.

**Inbound SMS.** `handleInboundSms`: message insert (unique on the message SID → re-delivered webhooks are no-ops), then: opt-out/in keywords; human mode → notify staff, no AI; otherwise an `agent-reply` job keyed by the message.

**Agent turn** (`src/server/agent/agent.ts`). Takes a Postgres advisory lock on the conversation (one turn at a time across workers), skips if the caller's latest message was already answered by the AI or staff (so two quick texts get one reply that reads both), loads business data, the last 20 messages and the structured state, then loops (≤ 6 rounds): ask the LLM → for each tool call validate with Zod → run → store an `AgentStep` → feed the result back. The final text passes the price/policy guardrail, is trimmed to SMS size, and is sent only if staff haven't taken over in the meantime. After 12 AI turns, or on a provider error, the conversation goes to staff.

**Booking** (`src/server/bookings.ts`). `create_booking` first proposes (`NEEDS_CONFIRMATION`); the real write happens on a later turn after the caller agrees. The write re-checks the exact slot, then inserts; if a concurrent booking won, Postgres raises `23P01` and the caller is offered the nearest alternatives. Side effects: owner notification row + email job, calendar mirror job, reminder job keyed by booking id + start time (a reschedule creates a new key, so a stale reminder can never fire; the reminder job also re-checks the booking).

**Availability** (`src/server/availability/engine.ts`). For each local day in the window: opening hours ∩ each qualified staff member's hours, a 15-minute grid in _wall-clock_ time (times that don't exist on spring-forward day are skipped; fall-back produces unique instants), service duration must fit, `[start, start + duration + buffer)` must not overlap any confirmed booking's `[start, blocked_until)` or the owner's Google busy times, and a 60-minute lead time. Options are spread ≥ max(60 min, duration) apart and assigned to the least-busy staff member.

**Dates** (`src/server/agent/dates.ts`). chrono-node runs on a reference date that carries the business's local wall-clock fields; only the parsed components are used and placed into the zone with Luxon. "after 3", "before 11am", "morning/afternoon/evening", weekends and "next week" are handled explicitly; "next week" and day/month-ambiguous "3/4" are flagged for confirmation.

**Daily summary.** Every 5 minutes the worker checks each business; once its local clock passes 19:00 it inserts that day's `daily_summaries` row (unique → exactly once even with several workers) and emails it. `/reports` shows the history and today-so-far.

## Providers

| Interface           | Mock (default)                                                                 | Real                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `TelephonyProvider` | writes `dev_messages`; the simulator reads them                                | Twilio REST + HMAC-SHA1 signature validation                                                                                                   |
| `LlmProvider`       | deterministic intent + slot-filling state machine emitting the same tool calls | OpenAI Chat Completions function calling; Claude via `@anthropic-ai/sdk` (manual tool loop, assistant blocks replayed unchanged within a turn) |
| `CalendarProvider`  | internal (Postgres only)                                                       | Google: OAuth, `freeBusy`, transparent mirrored events                                                                                         |
| `EmailProvider`     | writes `dev_emails` (`/dev/inbox`)                                             | Resend                                                                                                                                         |

## Security & privacy

- Twilio webhooks require a valid `X-Twilio-Signature` for the exact public URL; idempotency on call and message SIDs.
- Bearer JWT (HS256, 12 h) for owner routes; the user is reloaded per request; every query is scoped to the user's business (tested across two businesses).
- The web app keeps the API token inside the encrypted Auth.js cookie and proxies requests server-side.
- Phone numbers are masked in logs and in emails; no call recordings are stored; request logs contain paths only (simulator queries carry phone numbers).
- OAuth tokens AES-256-GCM encrypted at rest; OAuth `state` is a signed 10-minute token.
- Login and simulator writes are rate-limited per IP in Redis.

## Testing

Vitest against real Postgres (`missedcall_test`, recreated from migrations each run) and Redis db 1. Jobs are captured by a test sink and run explicitly, so agent conversations are deterministic; one suite runs real BullMQ workers end to end. The frontend repo adds unit tests and Playwright flows against the seeded Docker stack.
