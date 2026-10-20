# MissedCall AI Backend — Checklist

Spec: `requirements/PROJECT_REQUIREMENTS.md`. This repo holds the API, worker, agent, providers,
schema, migrations and seed. Companion repo: `missedcall-frontend` (all pages + Playwright).
Legend: `[ ]` pending · `[~]` in progress · `[x]` done & verified · `[!]` blocked.

### Phase 1 — Scaffold

- [x] Hono API, env validation, error format, request ids, `/api/health` + `/api/ready`
- [x] Auth: register, login (rate-limited), me; Bearer JWT; user reloaded per request
- [x] BullMQ queues + worker entrypoint, heartbeat healthcheck
- [x] Dockerfile (one image, two roles), compose on `missedcall-net`, `.env.example`
- [x] ESLint, Prettier, Vitest (test DB + Redis db 1), CI (tests + Docker boot)

### Phase 2 — Schema, migrations, seed

- [x] Drizzle schema for every spec §5 table (+ notifications, daily summaries, calendar connections)
- [x] Exclusion constraint (`btree_gist`, staff + `[start, end + buffer)`), CHECKs
- [x] Seed: Glow Studio Salon (3 staff, 6 services, FAQ, owner login), BrightSmile Dental (2 dentists, 4 services)
- [x] 30 days of history (121 calls, 91 conversations, 53 AI bookings) replayed through the real pipeline

### Phase 3 — Availability engine

- [x] Opening hours ∩ staff hours, service duration + buffer, existing bookings, lead time
- [x] Up to 5 well-spread options, optional staff, business timezone
- [x] Tests incl. DST boundaries (spring forward / fall back)

### Phase 4 — Providers

- [x] `TelephonyProvider`: Mock (dev_messages) + Twilio (REST send, signature validation)
- [x] `LlmProvider`: Mock state machine + OpenAI + Anthropic tool calling
- [x] `CalendarProvider`: Internal (default) + Google (OAuth, freeBusy, events insert/patch/delete)
- [x] `EmailProvider`: Mock (dev_emails) + Resend
- [!] Live provider calls — need the owner's keys (see `docs/portfolio.md`)

### Phase 5 — Missed-call trigger & conversations

- [x] Voice webhooks (no-answer/busy/failed) + simulator call → Call → greeting (measured 86 ms live)
- [x] 30-minute dedup reuses the open conversation; first-response time recorded
- [x] Inbound SMS webhook + simulator SMS; idempotent on provider SID; signature validation
- [x] STOP/UNSUBSCRIBE/START handling; opted-out callers never texted
- [x] One follow-up nudge when the caller doesn't reply

### Phase 6 — Agent

- [x] Tools with Zod validation; the LLM never writes to the DB directly
- [x] Guardrails: prices/policies only from data (output check), 12-turn cap, confirm-before-book enforced server-side, chrono-node dates in business tz echoed back
- [x] Memory: last 20 messages + structured state; AgentStep per tool call
- [x] Mock LLM state machine emitting the same tool calls; OpenAI + Anthropic adapters
- [x] 10 scenario tests (`tests/agent-scenarios/`) + guardrail tests with a scripted model

### Phase 7 — Bookings

- [x] create/reschedule/cancel through one service (exclusion constraint backstop)
- [x] Owner email + dashboard notification, 24 h reminder job (moved/cancelled with the booking), staff changes texted
- [x] Concurrency test: 10 simultaneous bookings for one slot → exactly one success

### Phase 8 — Dashboard APIs & daily summary

- [x] Conversations list/detail, takeover, hand-back, owner reply
- [x] KPIs (7/30 days), calendar feed, callbacks, notifications
- [x] Daily summary at 7 PM local (once per day), `/api/reports/*`
- [x] CRUD: business, hours, services, staff, FAQs; onboarding endpoint; phone number assignment

### Phase 9 — Simulator & dev APIs

- [x] `/api/simulator/call`, `/sms`, `/thread` with agent internals; `/api/dev/inbox`
- [x] Google OAuth connect/callback/disconnect endpoints
- [x] `pnpm smoke`: measured end-to-end conversation against a running stack

### Phase 10 — Docs & verification

- [x] README (mermaid sequence, guardrails, real Twilio + ngrok steps, Google Calendar setup)
- [x] `docs/architecture.md`, `docs/portfolio.md` (owner TODOs only for keys/demo/recordings)
- [x] Clean-room run from fresh clones; CI green

### Spec §13 acceptance

- [x] Full demo through `/simulator` with zero API keys (clean-room + Playwright)
- [x] All 10 agent scenario tests pass
- [x] Double booking impossible (exclusion constraint + 10-way concurrency test)
- [x] Agent never states prices/policies not in business data (output guardrail + tests)
- [x] Human takeover pauses the AI, hand-back resumes it (API tests + Playwright)
- [x] Daily summary email visible in `/dev/inbox` (API test + screenshot)
- [x] Real Twilio setup documented step by step (README)
- [x] CI green, README complete
