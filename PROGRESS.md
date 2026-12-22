# Progress

## Phase 1 — Scaffold (2026-10-20)

- Done: Hono API with request ids, JSON error format, secure headers, CORS allowlist, health + readiness (Postgres, Redis, provider modes); env validation (Zod) with provider/key consistency checks; JWT auth (register, login with Redis rate limit, me); BullMQ queues (`realtime`, `scheduled`) + worker entrypoint with heartbeat healthcheck and the summary scheduler; Drizzle schema for every spec §5 table plus the exclusion-constraint migration; Dockerfile (one image, two roles), compose (postgres, redis, api, worker) on `missedcall-net`; CI (lint, typecheck, tests with Postgres + Redis services, full-stack Docker boot).
- Verified: lint, typecheck, 5 tests; `docker compose up --build --wait` → all four services healthy, `/api/ready` reports DB and Redis up.
- Next: Phase 2 — seed, exclusion-constraint test.

## Phase 3 — Availability engine (2026-10-20)

- Done: pure engine (opening ∩ staff hours, duration + buffer, existing bookings, 60-min lead time, 15-min grid, DST-safe wall-clock stepping), spread option picker (≤ 5, ≥ max(60 min, duration) apart, least-busy staff), exact-slot check.
- Verified: 12 tests incl. spring-forward (non-existent 02:xx skipped), fall-back (unique increasing instants), buffers, lead time.

## Phase 4 — Providers (2026-10-20/21)

- Done: `TelephonyProvider` (mock → `dev_messages`; Twilio REST send + HMAC-SHA1 signature validation), `EmailProvider` (mock → `dev_emails`; Resend), `CalendarProvider` (internal default; Google OAuth with encrypted tokens + refresh, freeBusy, transparent mirrored events), `LlmProvider` (mock state machine, OpenAI function calling over HTTP, Anthropic SDK manual tool loop with low effort and `fallbacks: "default"`).
- Verified: our Twilio signature matches the official `twilio` library; request shapes for Twilio/Resend/Google/OpenAI/Anthropic tested with fake fetch. Not verified: live calls (no keys).

## Phase 5 — Missed-call trigger & conversations (2026-10-21)

- Done: missed call → call + conversation (30-min reuse, idempotent call SID) → greeting job with first-response time; inbound SMS (idempotent message SID), STOP/START (CANCEL deliberately not an opt-out word), human mode, one follow-up nudge, per-conversation advisory lock.
- Found & fixed: JS dates drop Postgres microseconds, so "messages after X" matched X itself → comparisons moved into SQL; system texts (reminders, staff notices) no longer count as answering the caller.

## Phase 6 — Agent (2026-10-21)

- Done: 8 Zod-validated tools (spec's 7 + `update_state`), confirm-before-act enforced server-side (proposal in an earlier turn + a newer customer message), price/policy output guardrails with logged blocked drafts, 12-turn cap, chrono-node dates in business tz echoed back (ambiguous "next week"/"3/4" confirmed first), 20-message memory + structured state, AgentStep per tool call, errors hand over to staff.
- Verified: the 10 spec scenarios + 6 guardrail tests with a scripted misbehaving model (invented price, ungrounded policy, invalid args, unknown tools, other callers' bookings, booking without confirmation).

## Phase 7 — Bookings (2026-10-21)

- Done: create/reschedule/cancel with exclusion-constraint backstop, staff fallback on reschedule, owner email + dashboard notification, staff changes texted to the customer, 24 h reminder keyed by start time (stale reminders skipped), calendar mirror job.
- Verified: 10 concurrent bookings for one slot → exactly 1 success; overlapping-with-buffer collisions; raw SQL insert rejected (23P01).

## Phase 8/9 — APIs, daily summary, simulator (2026-10-21)

- Done: Twilio voice/voice-status/sms/message-status webhooks (signature-checked, TwiML), simulator (`/call`, `/sms`, `/thread` with internals; writes rate-limited), onboarding (mock +1555 number), business/hours/services/staff/FAQ CRUD, conversations (list/detail/takeover/handback/reply/close/start), bookings + availability, callbacks, notifications, dashboard KPIs (7/30 d + series), reports, daily summary at 7 PM local (exactly once per business/day), Google OAuth connect/callback/disconnect, dev inbox scoped to the business.
- Verified: 98 tests incl. real BullMQ worker flow, tenant isolation, forged webhook → 403.

## Seed (2026-10-21)

- Done: `pnpm seed` replays 30 days through the real pipeline with an injectable clock (runs at real speed from each event's time), adaptive scripted callers, staff walk-in bookings, daily summaries for the last week.
- Result (deterministic): 121 missed calls → 91 conversations → 53 AI bookings ($5,320) across Glow Studio Salon and BrightSmile Dental.
- Found & fixed while seeding: service forgotten when the date came later, "yes, tomorrow" after a price answer, "Kids Haircut" vs "Haircut", looser FAQ wording (regression tests added).
- Live check (`pnpm smoke` against Docker): greeting 86 ms after "Call & miss"; agent replies 57–157 ms (mock LLM, through Redis + worker).
- Next: frontend repo (done, see `missedcall-frontend/PROGRESS.md`).

## Phase 10 — Docs & verification (2026-10-21)

- Done: README (mermaid sequence, Guardrails table, real Twilio + ngrok and Google Calendar steps, API map), `docs/architecture.md`, `docs/portfolio.md` (owner TODOs only for keys, demo, recordings, CI token, visibility). Fixes from the frontend's visual review: completed bookings stay on the calendar feed, brand-coloured email buttons.
- Clean-room run from fresh GitHub clones: compose up healthy, seed 121 calls → 91 conversations → 53 AI bookings ($5,050), `pnpm smoke` booked through Redis + worker (greeting 86 ms, replies 59–155 ms), frontend Playwright suite against the fresh stack.
- Verified: 100 tests, CI green.

## Phase 11 — Voice agent (2026-12-22, branch `feat/voice-agent`)

- Done: migration `0003_voice` (conversation channel, call kind and end details), channel-aware agent (voice prompt, spoken fallbacks, `deliver`), `src/server/voice.ts` (start, turn, end), Vapi custom-LLM endpoint (JSON + SSE) and server events (Bearer/HMAC), owner assistant JSON, simulator voice routes, inbox fields (channel, call summary/recording), `docs/vapi-setup.md`.
- Verified: 111 tests (11 new in `tests/voice.test.ts`: spoken booking with confirm step and SMS confirmation, resent turn, auth, business from URL, HMAC good/bad/stale, silent hang-up texted back, handoff, simulator, assistant JSON, inbox follow-up); lint and typecheck clean.
- Owner: a real number needs a Vapi account and number (paid); the simulator's Voice call is free.
