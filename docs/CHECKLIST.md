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
- [ ] Seed: Glow Studio Salon (3 staff, 6 services, FAQ, owner login), BrightSmile Dental (2 dentists, 4 services)
- [ ] 30 days of history (~120 calls, ~90 conversations, ~55 bookings) built through the real availability/booking code

### Phase 3 — Availability engine

- [ ] Opening hours ∩ staff hours, service duration + buffer, existing bookings, lead time
- [ ] Up to 5 well-spread options, optional staff, business timezone
- [ ] Tests incl. DST boundaries (spring forward / fall back)

### Phase 4 — Providers

- [ ] `TelephonyProvider`: Mock (dev_messages) + Twilio (REST send, signature validation)
- [ ] `LlmProvider`: Mock state machine + OpenAI + Anthropic tool calling
- [ ] `CalendarProvider`: Internal (default) + Google (OAuth, freeBusy, events.insert/patch/delete)
- [ ] `EmailProvider`: Mock (dev_emails) + Resend

### Phase 5 — Missed-call trigger & conversations

- [ ] Voice-status webhook (no-answer/busy/failed) + simulator call → Call → greeting within 10 s
- [ ] 30-minute dedup reuses the open conversation; first-response time recorded
- [ ] Inbound SMS webhook + simulator SMS; idempotent on provider SID; signature validation
- [ ] STOP/UNSUBSCRIBE/START handling; opted-out callers never texted
- [ ] One follow-up nudge when the caller doesn't reply

### Phase 6 — Agent

- [ ] Tools with Zod validation; the LLM never writes to the DB directly
- [ ] Guardrails: prices/policies only from data (output check), 12-turn cap, confirm-before-book enforced server-side, chrono-node dates in business tz echoed back
- [ ] Memory: last 20 messages + structured state; AgentStep per tool call
- [ ] Mock LLM state machine emitting the same tool calls; OpenAI + Anthropic adapters
- [ ] 10 scenario tests (`tests/agent-scenarios/`)

### Phase 7 — Bookings

- [ ] create/reschedule/cancel through one transactional service (exclusion constraint backstop)
- [ ] Confirmation SMS, owner email + dashboard notification, 24 h reminder job (moved/cancelled with the booking)
- [ ] Concurrency test: simultaneous bookings for one slot → exactly one success

### Phase 8 — Dashboard APIs & daily summary

- [ ] Conversations list/detail, takeover, hand-back, owner reply
- [ ] KPIs (7/30 days), calendar feed, callbacks, notifications
- [ ] Daily summary at 7 PM local (once per day), `/api/reports`
- [ ] CRUD: business, hours, services, staff, FAQs; onboarding endpoint; phone number assignment

### Phase 9 — Simulator & dev APIs

- [ ] `/api/simulator/call`, `/sms`, `/thread` with agent internals; `/api/dev/inbox`
- [ ] Google OAuth connect/disconnect endpoints

### Phase 10 — Docs & verification

- [ ] README (mermaid sequence, guardrails, real Twilio + ngrok steps, Google Calendar setup)
- [ ] `docs/architecture.md`, `docs/portfolio.md` (owner TODOs only for keys/demo/recordings)
- [ ] Clean-room run from a fresh clone; CI green
