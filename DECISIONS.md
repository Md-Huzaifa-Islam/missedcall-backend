# Decisions

One line per decision, with the reason.

- Frontend and backend are separate repositories that share no code (owner's layout). The spec's single Next.js full-stack app is split: this repo holds the HTTP API (the spec's Route Handlers), the BullMQ `worker`, the agent, providers, Drizzle schema and seed; `missedcall-frontend` holds every page. Types the UI needs are duplicated there.
- The spec is at `requirements/PROJECT_REQUIREMENTS.md` (owner's layout).
- API framework: Hono on `@hono/node-server`. It keeps the Route-Handler style (Web `Request`/`Response`), is small, and `app.request()` lets tests exercise routes without a network port.
- Layout follows spec §11 inside the backend: `src/app` (HTTP routes), `src/server` (agent, tools, availability, providers), `src/worker`, `drizzle/`, `tests/agent-scenarios/`.
- One image, two roles (`dist/app/main.js` API, `dist/worker/main.js` worker); only the API applies migrations at startup.
- Pinned majors: TypeScript 5.9, Zod 3.25, Drizzle ORM 0.45 / drizzle-kit 0.31, BullMQ 5, ioredis 5, Vitest 3, Hono 4: proven together; newer majors (TS 7, Zod 4, Vitest 5, BullMQ 6) are too fresh.
- Compose host ports default to Postgres 5440 / Redis 6390 / API 4040 (web 3040) so they don't clash with the other portfolio projects; network `missedcall-net`.
- Auth: the spec's Auth.js (credentials) lives in the web app. Its `authorize()` calls `POST /api/auth/login` here, which returns a short-lived HS256 JWT; the web app keeps it inside the Auth.js session and forwards it as a Bearer token. The API loads the user on every request, so a business created during onboarding is visible immediately.
- Self-service sign-up (`POST /api/auth/register`) exists so the onboarding wizard is reachable by a brand-new owner; the seeded owners skip it.
- Two BullMQ queues: `realtime` (greeting SMS, agent replies) and `scheduled` (follow-ups, reminders, notifications, calendar sync, summary tick), so a burst of scheduled work never delays a reply.
- Tests use database `missedcall_test` (recreated from the migrations each run) and Redis db 1; jobs are captured through a test sink and run explicitly, plus one suite drives a real BullMQ worker.
- Worker liveness is a Redis heartbeat key (TTL 30 s) checked by `dist/worker/health.js`, since the worker has no HTTP port.
- Weekdays use ISO numbering (1 = Monday … 7 = Sunday); opening/staff hours are local "HH:MM" strings; no row means closed.
- The agent gets one tool beyond the spec's seven, `update_state({intent, customerName})`, so real models and the mock record intent and name through the same validated path (intent drives the inbox and reports).
- Confirm-before-act is enforced by the tools, not the prompt: the first `create_booking` / `reschedule_booking` / `cancel_booking` call only proposes (`NEEDS_CONFIRMATION` + summary, stored in `state.pending`); the action runs when the same arguments come back after a newer customer message.
- `check_availability` accepts the caller's own words in `when`; the server parses them (chrono-node, business timezone) and returns the interpretation to read back. "next week" and day/month-ambiguous dates like "3/4" (read as US) are confirmed before slots are offered.
- Exact-time requests ("Friday at 3pm") check that time first; if taken, the five nearest free times within a week are offered.
- Output guardrails: money amounts must equal a service price or appear in the FAQ/about text; sentences about refunds, fees, deposits, parking, insurance, policies etc. must be ≥ 60% grounded in the business's own words. A failing reply is replaced by a call-back offer and the draft is logged as a `guardrail` step.
- Opt-out words are STOP, STOPALL, UNSUBSCRIBE, END and QUIT (whole message). CANCEL is deliberately not one, because callers use it for appointments; the README explains removing it from Twilio's Advanced Opt-Out list. With Twilio handling opt-out (`TWILIO_HANDLES_OPT_OUT=true`) the app records STOP/START silently.
- Escalation (caller request, 12-turn cap, provider error) sets `mode = HUMAN` as well as `NEEDS_HUMAN`, so the AI stays quiet until staff hand back; hand-back resets the turn counter.
- Only AI or staff messages count as answering the caller; system texts (reminders, staff-made booking notices) don't suppress the agent.
- Message ordering checks compare timestamps in SQL, because JavaScript dates drop the microseconds Postgres stores.
- Reminders: one delayed job per booking id + start time; rescheduling removes the old job and adds a new one, and the job re-checks the booking before texting. Bookings less than 24 h away get no reminder.
- Customer-facing texts for staff changes (manual booking, reschedule, cancel from the dashboard) are sent as `SYSTEM` messages; the agent's own reply is the confirmation for AI bookings.
- Google Calendar: Postgres stays the source of truth; Google busy times block every staff member of the business (one connected calendar per business), and mirrored events are `transparent` so they never show up as busy.
- The daily summary is sent by a 5-minute tick; the unique (business, local date) row makes it exactly once. Unresolved = needs a human, or the caller's last message is unanswered.
- The simulator is public in mock mode (`SIMULATOR_ENABLED` defaults to on with mock telephony) and only its writes are rate-limited (60/min/IP; reads 10× that, because the UI polls).
- The dev inbox shows only emails addressed to the signed-in user's business.
- An injectable application clock (`src/lib/clock.ts`, also driving Luxon) lets the seed replay 30 days of history through the real code; it runs at real speed from each event's time, so stored durations are real.
- The mock LLM is a deterministic state machine whose private memory lives in `state.mock`; real providers rely on the transcript instead.
- Claude defaults to `claude-opus-5-5` (overridable with `ANTHROPIC_MODEL`) with `output_config.effort: "low"` for short SMS turns and `fallbacks: "default"`; OpenAI defaults to `gpt-4.1-mini` over HTTP.
- Items that need the owner's accounts or keys (live demo, recordings, Twilio/LLM/Google/Resend keys, CI token) are tracked in `docs/portfolio.md`; everything else in the docs is measured.

## Voice agent (2026-12-22, spec `11-missedcall-voice.md` in workspace-hub)

- Vapi calls us as a **custom LLM** instead of running its own model with our tools: one prompt, one tool loop and the server-side guardrails for both channels. Vapi's chat history is ignored; our stored transcript is the history (Vapi's can hold half-spoken, interrupted lines).
- A voice call is its own conversation (`channel = VOICE`). Texting never continues a call transcript: inbound SMS and missed-call reuse only SMS conversations, and a staff reply on a call goes to the caller's SMS conversation (web callers have no number: 409).
- `deliver()` picks the channel: SMS conversations are texted, voice replies are stored as `deliveryStatus = 'spoken'` and returned to Vapi.
- Idempotency: the call row is unique on `vapi:<call id>`; each caller turn is a message with `providerSid = <call>#<n>` (n = number of user turns Vapi sent), so a resent request returns the stored reply.
- Auth: custom-LLM requests need `Authorization: Bearer VAPI_SECRET` (constant-time compare). Server events use the HMAC credential when `VAPI_HMAC_SECRET` is set (5-minute window), else the same token. The routes return 404 when `VAPI_SECRET` is unset.
- The business comes from the assistant's model URL (`/b/:businessId`), then `metadata.businessId`, then the called number.
- After the call: booked → confirmation SMS; silent hang-up → normal missed-call flow (new SMS conversation); otherwise an ACTIVE call is closed. Handoff stays NEEDS_HUMAN for staff.
- Spoken style comes from the voice prompt for real models; `tidySpoken` removes list markers, links and line breaks for any model, and the mock rewords its SMS phrases on voice.
